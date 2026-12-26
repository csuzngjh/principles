/** Shared settlement of the Evaluator/Reviewer durable verdict, not a new state machine. */
import { PDRuntimeError } from '../error-categories.js';
import type { RuntimeStateManager } from '../store/runtime-state-manager.js';
import type { LeaseFence } from '../store/lifecycle/lease-fence.js';
import { createPITaskDiagnosticJson, hydratePITaskRecord, mergePITaskMetadata, type HumanReviewContext, type PITaskMetadata } from './pitask-metadata.js';
import { planOwnerVerdictOverrideResume } from './owner-review.js';

export async function settleVerdict(input: {
  stateManager: RuntimeStateManager;
  fence: LeaseFence;
  executionRunId: string;
  sourceRunId: string;
  resultRef: string;
  ownerResolutionId?: string;
  humanReview?: Omit<HumanReviewContext, 'revisionEpoch'>;
  intentApplied: boolean;
}): Promise<void> {
  const current = await input.stateManager.getTask(input.fence.taskId);
  const pi = current ? hydratePITaskRecord(current) : null;
  if (!pi) throw new PDRuntimeError('storage_unavailable', 'Verdict metadata missing');
  const epoch = pi.revisionCount ?? 0;
  const intent = pi.completionIntent;
  const owner = planOwnerVerdictOverrideResume(pi);
  if (input.ownerResolutionId !== undefined) {
    if (!owner || owner.resolution.resolutionId !== input.ownerResolutionId || owner.resolution.sourceRunId !== input.sourceRunId) {
      throw new PDRuntimeError('execution_failed', 'Owner resolution superseded before verdict settlement');
    }
  } else if (owner || !intent || intent.sourceRunId !== input.sourceRunId || intent.revisionEpoch !== epoch) {
    throw new PDRuntimeError('execution_failed', 'Verdict intent superseded before settlement');
  }
  const overrides: Partial<PITaskMetadata> = {};
  if (input.intentApplied && intent?.sourceRunId === input.sourceRunId && intent.revisionEpoch === epoch) {
    overrides.completionIntent = { ...intent, status: 'applied' };
  }
  if (input.ownerResolutionId !== undefined && owner?.resolution.status === 'pending') {
    overrides.ownerResolutions = pi.ownerResolutions?.map(r => r.resolutionId === input.ownerResolutionId
      ? { ...r, status: 'applied', appliedAt: new Date().toISOString() } : r);
  }
  if (input.humanReview) overrides.humanReviewContext = { ...input.humanReview, revisionEpoch: epoch };
  await input.stateManager.finalizeVerdictIntent({
    fence: input.fence, runId: input.executionRunId, expectedDiagnosticJson: current?.diagnosticJson ?? null,
    diagnosticJson: createPITaskDiagnosticJson(mergePITaskMetadata(pi, overrides)),
    settlement: input.humanReview ? { status: 'needs_human_review', reason: input.humanReview.reasonCode }
      : { status: 'succeeded', resultRef: input.resultRef },
  });
}
