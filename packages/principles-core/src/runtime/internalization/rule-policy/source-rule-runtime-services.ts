import {
  hasMachineSourceIdentityReceipt, hasRecordedMachineSourceRuleReceipt, makeWorkspaceLedgerIdentityDeps,
} from '../../activation/ledger-identity.js';
import type { SourceMaterialAuthorizationPort } from '../../source-material-authorization.js';
import type { SqliteConnection } from '../../store/sqlite-connection.js';
import {
  machineSourceRuleAssociationManaged, recoverCommittedSourceRuleAssociationFacts, recoverParkedSourceRuleAssociationFacts, type SourceRuleAssociationFact,
} from '../../store/candidate/sqlite-source-rule-association.js';
import {
  clearSourceRulePrivateDraftBodies, inspectSourceRuleNativeToolScope, markSourceRuleWorkerExamined, readPrivateSourcePolicyDraft,
  readSourceRuleNativeToolScope, readVerifiedSourcePrivateScribeDesign, sourceRuleWorkerWindow, takeSourceRuleWorkerSlot,
} from '../../store/candidate/sqlite-source-rule-private-draft.js';
import {
  captureOwnerReviewedRuleBoundary, ownerReviewedRuleBoundaryInArtifact, readOwnerReviewedRuleBoundary,
} from './owner-reviewed-rule-boundary.js';
import {
  enqueueIndependentlyVerifiedSourceRule, nativeSourceRuleGovernanceComposition, type IndependentNativeRuleEvidenceReader,
} from './private-source-approval.js';

type WorkerScope = {
  readonly connection: SqliteConnection;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
};
type WorkerQualifier = Pick<Parameters<typeof recoverParkedSourceRuleAssociationFacts>[0],
  'qualifySourceRule' | 'requeueVerifiedScribes'>;

function maintainWorkerScope(scope: WorkerScope & WorkerQualifier): {
  readonly cleanupFailed: boolean; readonly recoveryFailed: boolean;
} {
  let cleanupFailed = false;
  let recoveryFailed = false;
  try { clearSourceRulePrivateDraftBodies(scope); } catch { cleanupFailed = true; }
  try { recoverCommittedSourceRuleAssociationFacts(scope); } catch { recoveryFailed = true; }
  try { recoverParkedSourceRuleAssociationFacts(scope); } catch { recoveryFailed = true; }
  return { cleanupFailed, recoveryFailed };
}

function readObservationBoundary(connection: SqliteConnection, scope: Pick<SourceRuleAssociationFact,
  'principleId' | 'principleVersion' | 'principleDigest'>, fact?: SourceRuleAssociationFact) {
  const nativeScopeInspection = fact === undefined ? null : inspectSourceRuleNativeToolScope(connection, fact);
  return {
    reference: readOwnerReviewedRuleBoundary(connection, scope),
    nativeSource: fact === undefined ? null : readSourceRuleNativeToolScope(connection, fact),
    nativeScopeInspection,
  };
}

type AdvanceWorkerScope = WorkerScope & {
  readonly now: string;
  readonly ordinaryReady: boolean;
  readonly isCapabilityEnabled: () => boolean;
  readonly qualify: (fact: SourceRuleAssociationFact) => NonNullable<ReturnType<typeof readVerifiedSourcePrivateScribeDesign>>['qualityKind'] | null;
  readonly evidence: IndependentNativeRuleEvidenceReader;
  readonly generate: (work: WorkerScope & {
    readonly scribeTaskId: string; readonly candidateId: string;
    readonly consentHosts: NonNullable<ReturnType<typeof readVerifiedSourcePrivateScribeDesign>>['consentHosts'];
    readonly evidenceRefs: readonly string[];
    readonly isCapabilityEnabled: () => boolean;
  }) => Promise<boolean>;
};

/** Select and advance at most one managed rule without exposing private drafts or scheduler internals. */
async function advanceWorkerScope(input: AdvanceWorkerScope): Promise<{ readonly taskId: string } | null> {
  const { connection, sourceMaterialAuthorization } = input;
  const positions = sourceRuleWorkerWindow(connection, input.now, {
    codex: input.evidence.readCurrentForwardScopeGeneration?.('codex') ?? null,
    workbuddy: input.evidence.readCurrentForwardScopeGeneration?.('workbuddy') ?? null,
    openclaw: input.evidence.readCurrentForwardScopeGeneration?.('openclaw') ?? null,
  });
  if (!positions.length || !takeSourceRuleWorkerSlot(connection, input.ordinaryReady)) return null;
  for (const position of positions) {
    if (!Number.isFinite(Date.parse(position.readyAt))) continue;
    markSourceRuleWorkerExamined(connection, position.scribeTaskId);
    const scope = { connection, sourceMaterialAuthorization, scribeTaskId: position.scribeTaskId, candidateId: position.candidateId };
    if (position.previouslyReviewed === 1 && !input.isCapabilityEnabled()) continue;
    if (position.resumeOnly === 1 || position.previouslyReviewed === 1) {
      if (enqueueIndependentlyVerifiedSourceRule({ ...scope, independentEvidence: input.evidence }).status === 'pending_owner') {
        return { taskId: position.scribeTaskId };
      }
      continue; // Unknown/completed historical requests are never resent.
    }
    const draft = readVerifiedSourcePrivateScribeDesign(scope);
    if (!draft || input.qualify(draft.fact) !== draft.qualityKind) continue;
    const existing = readPrivateSourcePolicyDraft(scope);
    if (!existing) {
      const accepted = await input.generate({ ...scope, consentHosts: draft.consentHosts, evidenceRefs: draft.evidenceRefs,
        isCapabilityEnabled: () => input.isCapabilityEnabled() && input.qualify(draft.fact) === draft.qualityKind });
      if (!accepted) continue;
    }
    if (input.isCapabilityEnabled()) {
      const outcome = enqueueIndependentlyVerifiedSourceRule({ ...scope, independentEvidence: input.evidence });
      if (outcome.status === 'pending_owner' || !existing) return { taskId: position.scribeTaskId };
    }
  }
  return null;
}

/** Host scheduling and native fact reading; the host only supplies its existing model and observation ports. */
export const sourceRuleWorkerRuntime = Object.freeze({
  maintain: maintainWorkerScope,
  advance: advanceWorkerScope,
  readObservationBoundary,
  withdrawPrivateBodies: clearSourceRulePrivateDraftBodies,
});

/** Shared existing Owner flow; no authority is issued by a model, renderer, or host selector. */
export const sourceRuleOwnerReview = Object.freeze({
  workspaceIdentity: makeWorkspaceLedgerIdentityDeps,
  composeCurrentEvidence: nativeSourceRuleGovernanceComposition,
  isMachineArtifact: hasMachineSourceIdentityReceipt,
  preserveRecordedDecision: hasRecordedMachineSourceRuleReceipt,
  isSystemReview: machineSourceRuleAssociationManaged,
  canCaptureReviewedPrompt: (content: string): boolean => ownerReviewedRuleBoundaryInArtifact(content) !== null,
  captureExplicitPromptReview: captureOwnerReviewedRuleBoundary,
});
