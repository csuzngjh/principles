/** RulePolicy refinement trigger scan: derives queue work from the decision ledger; never activates output. */
import { createHash } from 'node:crypto';
import {
  SqliteConnection,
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
import { loadActivePolicies } from './rule-policy-active.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import { readPolicyAppealsInWindow } from './rule-policy-appeals.js';

export interface PolicyRefinementScanResult {
  readonly scanned: number;
  readonly enqueued: readonly string[];
  readonly suppressed: readonly { readonly ruleLineageId: string; readonly reason: string }[];
}

/** Scan active live policies and enqueue one pending refiner task per triggered lineage. */
export async function scanPolicyRefinementTriggers(workspaceDir: string, stateManager: RuntimeStateManager): Promise<PolicyRefinementScanResult> {
  const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const allActivePolicies = loadActivePolicies(connection).active;
    const activePolicies = allActivePolicies.filter((policy) => policy.mode === 'live');
    const ledger = new SqliteDecisionLedgerStore(connection);
    const { effective } = loadPdConfigForPlugin(workspaceDir);
    const strictness = effective.config.workspace?.strictness ?? 'medium';
    const runtime = resolveRuntimeConfigForAgent(effective, 'artificer', {
      ignoreAgentEnabled: true, getEnvVar: name => process.env[name],
    });
    // Configuration identity is non-secret. Never persist credential values or provider messages.
    const binding = isRuntimeConfigError(runtime) ? [runtime.reason]
      : [runtime.runtimeProfileId, runtime.provider, runtime.model, runtime.baseUrl, runtime.apiKeyEnv];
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
      const metrics = computePolicyMetrics({
        decisions,
        applicableCount: ledger.countApplicableJudgements(active.ruleId, active.mode, { since, until: now }),
        labels,
        appeals,
        now,
      });
      const challengerActive = allActivePolicies.some((policy) => policy.mode === 'challenger' && policy.ruleLineageId === active.ruleLineageId);
      const decision: ShouldRefineResult = shouldRefine({ metrics, strictnessBudget: STRICTNESS_TRIGGER_BUDGETS[strictness], challengerActive });
      if (!decision.refine) continue;
      // A calendar tick is not new evidence. A terminal failure remains stopped until
      // a changed binding or reviewed evidence can justify another bounded attempt.
      const revision = JSON.stringify([
        active.artifactId, strictness, binding, decision.reasons,
        [...new Set(labels.map(label => JSON.stringify([label.targetKind, label.targetId, label.label])))].sort(),
        [...new Set(appeals.map(appeal => JSON.stringify([appeal.hostKind, appeal.projectWorkspacePath, appeal.hostSessionId, appeal.appealedAt])))].sort(),
      ]);
      const taskId = `policy-refiner-${createHash('sha256').update(revision).digest('hex').slice(0, 24)}`;
      const created = await stateManager.withWriteTransaction(async () => {
        if (await stateManager.getTask(taskId) !== null) return false;
        const inflight = await stateManager.listTasks({ taskKind: 'policy_refiner', statuses: ['pending', 'leased', 'retry_wait'], limit: 1000 });
        if (inflight.some(task => task.inputRef === active.artifactId)) return false;
        await stateManager.createTask({
          taskId,
          taskKind: 'policy_refiner',
          inputRef: active.artifactId,
          status: 'pending',
          attemptCount: 0,
          maxAttempts: 3,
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
      if (!created) {
        suppressed.push({ ruleLineageId: active.ruleLineageId, reason: 'refinement_revision_already_attempted' });
        continue;
      }
      enqueued.push(taskId);
    }
    return { scanned: activePolicies.length, enqueued, suppressed };
  } finally { connection.close(); }
}
