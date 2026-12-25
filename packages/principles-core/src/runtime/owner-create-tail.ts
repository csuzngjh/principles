import type { LedgerAdapter } from './candidate-intake.js';
import type { RuntimeStateManager } from './store/runtime-state-manager.js';
import { currentEvaluation, isAdmissionProcessingRetryDeferred, pendingOwnerDecision } from './store/candidate/admission-document.js';
import { evaluateAndPersistAdmissionFromStore } from './pain-signal-admission-persistence.js';
import type { SourceMaterialAuthorizationPort } from './source-material-authorization.js';
import { buildDreamerSeedFromCandidate, findExistingDreamerTask } from './internalization/intake-to-internalization-bridge.js';
import { decideInternalizationRoute } from './internalization/internalization-route.js';
import { extractIntakeRecommendation } from './candidate-intake-service.js';
import { resolveSourcePainIdFromDiagnostician } from './owner-create-material.js';

export interface DreamerSeedReport {
  readonly status: 'created' | 'existing' | 'not_seeded';
  readonly taskId?: string;
  readonly reason?: string;
  readonly nextAction?: string;
}

interface OwnerCreateTailOptions {
  stateManager: RuntimeStateManager;
  ledgerAdapter: LedgerAdapter;
  candidateId: string;
  decisionId: string;
  pipelineMode?: 'full_chain';
  /** Only the authenticated exact CLI receipt can retry after the automatic budget is spent. */
  retryExhaustedAsOwner?: string;
  sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
}

/** Only the matching NEW Phase C receipt can finish this tail. No second intake, release, or approval. */
export async function finishOwnerCreateTail(opts: OwnerCreateTailOptions): Promise<{
  consumedState: 'consumed' | 'already_consumed'; dreamer: DreamerSeedReport;
} | null> {
  const { stateManager: manager, ledgerAdapter: ledger, candidateId, decisionId } = opts;
  const finish = async () => {
    const read = await manager.getAdmissionDocument(candidateId);
    if (!read.ok) throw new Error('owner_create_tail_admission_unreadable');
    const {document} = read;
    const processing = document?.processing;
    if (processing?.ownerCreateTailDecisionId !== decisionId) return null;
    if (isAdmissionProcessingRetryDeferred(processing)) throw new Error('owner_create_tail_retry_wait');
    const decision = document?.ownerDecisions?.find(d => d.decisionId === decisionId);
    if (!decision || decision.candidateId !== candidateId || decision.decision !== 'create'
        || decision.executionStatus !== 'applied' || !decision.resultingPrincipleId
        || pendingOwnerDecision(document) || currentEvaluation(document)?.decision !== 'admitted') {
      throw new Error('owner_create_tail_receipt_invalid');
    }
    const exhaustedOwnerRetry = processing.state === 'exhausted' && opts.retryExhaustedAsOwner === decision.ownerId;
    if (processing.state !== 'in_progress' && !exhaustedOwnerRetry) throw new Error(processing.blockedReason ?? 'owner_create_tail_not_runnable');
    const candidate = await manager.getCandidate(candidateId);
    if (!candidate || candidate.rawRecommendationKind !== 'principle' || candidate.status === 'expired') {
      throw new Error('owner_create_tail_candidate_invalid');
    }
    const current = await evaluateAndPersistAdmissionFromStore(manager, [candidateId], {
      taskId: candidate.taskId, persist: false, sourceMaterialAuthorization: opts.sourceMaterialAuthorization,
    });
    if (!current.ok || current.decisions.get(candidateId)?.decision !== 'admitted') {
      throw new Error('owner_create_tail_admission_refused:' + (!current.ok ? current.reason : current.decisions.get(candidateId)?.reason));
    }
    const identity = ledger.resolveCandidatePrincipleIdentity?.(candidateId, candidate.rawRecommendationKind);
    if (identity?.status !== 'resolved' || identity.principleId !== decision.resultingPrincipleId
      || identity.candidateId !== candidateId || (identity.basis !== 'principle_reuse' && identity.basis !== 'derived_candidate')) {
      throw new Error('owner_create_tail_ledger_identity_changed');
    }
    const consumedState = candidate.status === 'consumed' ? 'already_consumed' as const : 'consumed' as const;
    if (candidate.status === 'pending' && !await manager.transitionCandidateStatus(candidateId, 'pending', 'consumed')) {
      throw new Error('owner_create_tail_consume_conflict');
    }
    let dreamer: DreamerSeedReport;
    if (identity.basis === 'principle_reuse') {
      // B1 exact-duplicate, not a new principle to internalize.
      dreamer = { status: 'not_seeded', reason: 'dreamer_seed_suppressed: candidate resolved onto existing principle ' + identity.principleId };
    } else {
      const previous = await findExistingDreamerTask(id => manager.getTask(id), candidateId);
      if (previous) {
        dreamer = { status: 'existing', taskId: previous.taskId };
      } else {
        const sourcePainId = await resolveSourcePainIdFromDiagnostician(manager, candidate);
        if (!sourcePainId) throw new Error('owner_create_tail_source_pain_missing');
        const material = extractIntakeRecommendation(candidate, await manager.getArtifact(candidate.artifactId));
        if (!material.ok) throw material.error;
        const route = decideInternalizationRoute({ kind: candidate.rawRecommendationKind, abstractedPrinciple: material.recommendation.abstractedPrinciple ?? material.recommendation.text ?? candidate.description });
        if (route.route !== 'principle-ledger' || !route.ready) throw new Error('owner_create_tail_principle_not_ready');
        const seed = buildDreamerSeedFromCandidate(candidate, { route: route.route, ready: route.ready, sourcePainId, pipelineMode: opts.pipelineMode });
        // eslint-disable-next-line no-restricted-syntax -- discriminate the typed seed result
        if ('decision' in seed) throw new Error('owner_create_tail_seed_refused:' + seed.decision);
        const task = await manager.createTask({ taskId: seed.taskId, taskKind: seed.taskKind, status: seed.status,
          attemptCount: seed.attemptCount, maxAttempts: seed.maxAttempts, diagnosticJson: seed.diagnosticJson });
        dreamer = { status: 'created', taskId: task.taskId };
      }
    }
    if (!await manager.updateAdmissionProcessing(candidateId, { state: 'complete', attempts: processing.attempts, completedAt: new Date().toISOString() })) {
      throw new Error('owner_create_tail_completion_not_persisted');
    }
    return { consumedState, dreamer };
  };
  if (!ledger.withCandidateCoordination) throw new Error('owner_create_tail_coordination_unavailable');
  return ledger.withCandidateCoordination(candidateId, finish);
}
