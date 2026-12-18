import { withLockAsync } from '../../ledger-file-lock.js';
import { getLedgerFilePathPublic, readLedgerFileState } from '../../principle-tree-ledger.js';
import { resolvePdPath } from '../store/storage-paths.js';
import type { RuntimeStateManager } from '../store/runtime-state-manager.js';
import type { CandidateIdentityPort } from './candidate-identity.js';
import { candidateIdFromDreamerSeed } from '../activation/ledger-identity.js';
import { computeRuleCandidateReviewDigest, isEligibleRuleBindingTarget, isRuleCandidateMaterial } from '../principle-tree/rule-candidate-binding.js';
import type { RuleCandidateBindingRevision, RuleCandidateBindingSources } from '../types/rule-candidate-binding.js';
import { hydratePITaskRecord, mergePITaskMetadata, createPITaskDiagnosticJson, hasConsumedRevisionCause } from './pitask-metadata.js';

type Refused = { status: 'refused'; reason: string; nextAction: string };
const refuse = (reason: string): Refused => ({ status: 'refused', reason, nextAction: 'Inspect the candidate chain and its revision budget in Console.' });

/** Server-owned selection; the caller cannot nominate an unrelated task. */
export async function resolveRuleBindingRevisionTarget(
  stateManager: RuntimeStateManager,
  candidateId: string,
): Promise<{ status: 'ready'; scribeTaskId: string; taskRevisionEpoch: number } | Refused> {
  const candidate = await stateManager.getCandidate(candidateId);
  if (!candidate || candidate.rawRecommendationKind !== 'rule') return refuse('candidate_kind_invalid');
  const tasks = await stateManager.listTasks();
  const dreamers = tasks.filter((task) => task.taskKind === 'dreamer' && candidateIdFromDreamerSeed(task.diagnosticJson) === candidateId);
  if (dreamers.length !== 1) return refuse('dreamer_lineage_not_unique');
  const [dreamer] = dreamers;
  if (!dreamer) return refuse('dreamer_missing');
  const philosophers = tasks.filter((task) => task.taskKind === 'philosopher' && hydratePITaskRecord(task)?.dependencyTaskIds.includes(dreamer.taskId));
  if (philosophers.length !== 1) return refuse('philosopher_lineage_not_unique');
  const [philosopher] = philosophers;
  if (!philosopher) return refuse('philosopher_missing');
  const scribes = tasks.filter((task) => task.taskKind === 'scribe' && hydratePITaskRecord(task)?.dependencyTaskIds.includes(philosopher.taskId));
  if (scribes.length !== 1) return refuse('scribe_lineage_not_unique');
  const [scribe] = scribes;
  const pi = scribe ? hydratePITaskRecord(scribe) : null;
  if (!scribe || !pi || pi.channel !== 'code_tool_hook') return refuse('scribe_metadata_invalid');
  if (dreamer.status !== 'succeeded' || philosopher.status !== 'succeeded') return refuse('predecessor_not_succeeded');
  return { status: 'ready', scribeTaskId: scribe.taskId, taskRevisionEpoch: pi.revisionCount ?? 0 };
}

type HistoricalReplay = {
  receipt: RuleCandidateBindingRevision;
  loadCandidateMaterial: RuleCandidateBindingSources['loadCandidateMaterial'];
};

type RevisionRequest = {
  stateManager: RuntimeStateManager;
  ledger: CandidateIdentityPort;
  candidateId: string;
  expectedBindingRevision: number;
  expectedScribeTaskId?: string;
  expectedTaskRevisionEpoch?: number;
  /** Only for a matched, authenticated earlier bind receipt. */
  historicalReplay?: HistoricalReplay;
};

type RevisionResult = { status: 'revision_started' | 'revision_already_started'; scribeTaskId: string; taskRevisionEpoch: number } | Refused;

function isOriginalUnstartedBindingPark(diagnosticJson: string | null | undefined): boolean {
  try {
    const metadata: unknown = JSON.parse(diagnosticJson ?? 'null');
    if (metadata === null || typeof metadata !== 'object') return false;
    const park: unknown = Reflect.get(metadata, 'identityPreflight');
    return park !== null && typeof park === 'object' && !Array.isArray(park)
      && Reflect.get(park, 'reason') === 'awaiting_owner_binding' && Reflect.get(park, 'detail') === 'missing'
      && Reflect.get(park, 'stage') === 'preflight_before_generation' && Reflect.get(park, 'generated') === false
      && Reflect.get(park, 'modelRequests') === 0;
  } catch { return false; }
}

/** Recheck exact review material under the ledger lock and the SQLite write transaction. */
async function historicalReviewStillMatches(args: RevisionRequest, replay: HistoricalReplay): Promise<boolean> {
  const state = readLedgerFileState(resolvePdPath(args.stateManager.connection.workspaceDir, 'STATE_DIR'));
  if (state.availability.status === 'unreadable') return false;
  const { principles, ruleCandidateBindings } = state.ledger.tree;
  const current = ruleCandidateBindings && Object.hasOwn(ruleCandidateBindings, args.candidateId)
    ? ruleCandidateBindings[args.candidateId]?.revisions.at(-1) : undefined;
  if (current?.action !== 'bind' || current.revision !== args.expectedBindingRevision
    || computeRuleCandidateReviewDigest(current) !== computeRuleCandidateReviewDigest(replay.receipt)) return false;
  const principle = Object.hasOwn(principles, current.principleId) ? principles[current.principleId] : undefined;
  if (!principle || computeRuleCandidateReviewDigest(principle) !== current.reviewedPrincipleDigest
    || !await isEligibleRuleBindingTarget(principle, replay)) return false;
  const candidate = await replay.loadCandidateMaterial(args.candidateId);
  return isRuleCandidateMaterial(candidate, args.candidateId, 'rule')
    && computeRuleCandidateReviewDigest(candidate) === current.reviewedCandidateDigest;
}

/** Binding grants one bounded revision of the existing task; never copies artifacts. */
export async function reviseRuleBindingOnce(args: RevisionRequest): Promise<RevisionResult> {
  if (args.historicalReplay === undefined) return reviseCurrentBinding(args);
  const stateDir = resolvePdPath(args.stateManager.connection.workspaceDir, 'STATE_DIR');
  // Keep the original Owner decision and both reviewed sources current through the SQLite CAS.
  // Ledger first, then the existing immediate transaction; no runner/provider in either lock.
  return withLockAsync(getLedgerFilePathPublic(stateDir),
    () => args.stateManager.withWriteTransaction(() => reviseCurrentBinding(args)));
}

async function reviseCurrentBinding(args: RevisionRequest): Promise<RevisionResult> {
  const target = await resolveRuleBindingRevisionTarget(args.stateManager, args.candidateId);
  if (target.status !== 'ready') return target;
  if (args.expectedScribeTaskId !== undefined && target.scribeTaskId !== args.expectedScribeTaskId) return refuse('scribe_target_mismatch');
  const identity = await args.ledger.resolveForCandidate(args.candidateId);
  if (identity.status !== 'resolved') return refuse(identity.reason);
  if (identity.basis !== 'owner_rule_binding' || identity.bindingRevision !== args.expectedBindingRevision
    || (args.historicalReplay !== undefined && identity.decisionId !== args.historicalReplay.receipt.decisionId)) return refuse('binding_revision_stale');
  const task = await args.stateManager.getTask(target.scribeTaskId);
  const pi = task ? hydratePITaskRecord(task) : null;
  if (!task || !pi) return refuse('scribe_missing');
  if (args.historicalReplay && !await historicalReviewStillMatches(args, args.historicalReplay)) {
    return refuse('historical_review_material_changed');
  }
  const cause = `rule-binding:${args.candidateId}:${args.expectedBindingRevision}`;
  // Same-cause crash recovery precedes status/epoch checks, for every state.
  if (pi.ruleBindingRevisionCauseId === cause || hasConsumedRevisionCause(pi, cause)) return { status: 'revision_already_started', scribeTaskId: task.taskId, taskRevisionEpoch: pi.revisionCount ?? 0 };
  if (args.historicalReplay !== undefined) {
    if (task.status !== 'needs_human_review' || task.attemptCount !== 0 || !isOriginalUnstartedBindingPark(task.diagnosticJson)) {
      return refuse('historical_replay_not_unstarted');
    }
    const [runs, artifacts] = await Promise.all([args.stateManager.getRunsByTask(task.taskId), args.stateManager.piArtifactStore.listBySourceTaskId(task.taskId)]);
    if (runs.length !== 0 || artifacts.length !== 0) return refuse('historical_replay_not_unstarted');
  }
  if (args.expectedTaskRevisionEpoch !== undefined && target.taskRevisionEpoch !== args.expectedTaskRevisionEpoch) return refuse('task_revision_stale');
  if (task.status !== 'succeeded' && task.status !== 'needs_human_review') return refuse(`task_in_flight_${task.status}`);
  // A lease blocks the reopen only while it is still live: a crashed worker's
  // expired lease must not strand the Owner's bounded revision forever.
  const leaseLive = task.leaseOwner !== null && task.leaseOwner !== undefined
    ? (task.leaseExpiresAt ? new Date(task.leaseExpiresAt).getTime() > Date.now() : true)
    : false;
  if (leaseLive) return refuse('task_lease_present');
  // This repair cannot acquire a fresh budget through another binding revision.
  if (pi.ruleBindingRevisionCauseId || pi.revisionCauseId?.startsWith('rule-binding:') || pi.consumedRevisionCauseIds?.some((c) => c.startsWith('rule-binding:'))) return refuse('revision_budget_exhausted');
  const metadata = mergePITaskMetadata(pi, {
    runnerDecision: undefined,
    completionIntent: undefined,
    revisionCount: (pi.revisionCount ?? 0) + 1,
    revisionCauseId: cause,
    ruleBindingRevisionCauseId: cause,
    revisionFeedback: 'Owner bound this rule candidate to a formal principle. Re-author and validate from the original evidence using the current Ledger identity. Preserve prior artifacts.',
  });
  const reopened = await args.stateManager.updateTaskIfDiagnosticJsonUnchanged(task.taskId, task.diagnosticJson ?? null, {
    diagnosticJson: createPITaskDiagnosticJson(metadata), status: 'pending', attemptCount: 0,
    // Clear an expired (non-live) lease left behind by a crashed worker; the
    // CAS below pins the exact lease values this decision was based on.
    ...(task.leaseOwner || task.leaseExpiresAt ? { leaseOwner: null, leaseExpiresAt: null } : {}),
  }, { expectedStatus: task.status, expectedAttemptCount: task.attemptCount, expectedMaxAttempts: task.maxAttempts,
    expectedLeaseOwner: task.leaseOwner ?? null, expectedLeaseExpiresAt: task.leaseExpiresAt ?? null , transitionAuthority: 'revision_reopen' });
  if (!reopened) {
    const concurrent = await args.stateManager.getTask(task.taskId);
    if (concurrent && hydratePITaskRecord(concurrent)?.ruleBindingRevisionCauseId === cause) {
      return { status: 'revision_already_started', scribeTaskId: task.taskId, taskRevisionEpoch: hydratePITaskRecord(concurrent)?.revisionCount ?? 0 };
    }
    return refuse('revision_snapshot_stale');
  }
  const fresh = await args.stateManager.getTask(task.taskId);
  return { status: 'revision_started', scribeTaskId: task.taskId, taskRevisionEpoch: fresh ? hydratePITaskRecord(fresh)?.revisionCount ?? 0 : 0 };
}
