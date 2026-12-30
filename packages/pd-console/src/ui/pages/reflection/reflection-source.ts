import type { OwnerDecisionViewCore, GovernanceExperienceSnapshot } from '@principles/core/runtime';
import type { EvidenceChainRecordData, ApprovalsGroupedData, ApprovalGroupRecordData } from '../../utils/validators.js';
import type { ActivationsData } from '../../utils/validators/activation.js';
import type { ApprovalReviewData } from '../../utils/approval-review.js';
import type { DecisionAction } from '../../utils/approval-readiness.js';
import type { ItemSource } from '../../utils/console-target.js';
import { isObject } from '../../utils/validators/primitives.js';
import { approvalRouteId } from '../review/review-items.js';
import { showsUnlinkedCandidateNote } from '../focus/focus-validation.js';

/** A projection can also contain cross-references guessed from timestamps.
 * Only the server's canonical task join can supply the words of this event. */
export function exactEpisode(rows: readonly EvidenceChainRecordData[], principleId: string) {
  const matches = rows.filter(row =>
    row.linkedPrincipleId === principleId && row.linkMode === 'canonical'
    && row.canonicalPainId?.trim() && row.linkedTaskId?.trim()
    && (!row.runtimeTaskId || row.runtimeTaskId === row.linkedTaskId)
    && row.hostKind && row.hostKind !== 'unknown' && row.correctionEvidence?.text.trim()
    && !row.degradedReason && row.state !== 'degraded' && row.state !== 'malformed');
  return matches.find(row => rows.filter(other => other.canonicalPainId === row.canonicalPainId).length === 1);
}

export function isEpisodeSource(detail: unknown, row: EvidenceChainRecordData): boolean {
  if (!isObject(detail) || !isObject(detail.principle)) return false;
  const { id, derivedFromPainIds } = detail.principle;
  return typeof id === 'string' && id === row.linkedPrincipleId && !!row.canonicalPainId
    && Array.isArray(derivedFromPainIds) && derivedFromPainIds.includes(row.canonicalPainId);
}

/** No text, session identifier or digest in the URL. The new read must still
 * describe the same source, not just another event for the same principle. */
export function sourceKey(row: EvidenceChainRecordData): string {
  return JSON.stringify([row.linkedPrincipleId, row.hostKind, row.id, row.canonicalPainId, row.linkedTaskId]);
}

/** A successful transport with a missing state store isn't an empty queue.
 * The complete workbench still owns records that cannot be tied to this page. */
export function noReflectionReason(queue: ApprovalsGroupedData, chainFailure: string | undefined) {
  if (chainFailure?.trim() || queue.note?.trim()) return 'unavailable' as const;
  if (queue.groups.some(group => group.status === 'pending' &&
    group.records.some(record => record.status === 'pending' && record.channel === 'prompt'))) return 'missing' as const;
  return 'empty' as const;
}

/**
 * `parked.ids` are the route keys a daily session put aside, and `parked.source`
 * is the workspace these approvals belong to — a route key names it, so a
 * record parked in another workspace is never taken for a held one here.
 */
export function reflectionChoices(grouped: ApprovalsGroupedData, evidence: EvidenceChainRecordData[], parked: { readonly ids: readonly string[]; readonly source: ItemSource | null }) {
  const choices = grouped.groups.flatMap(group => {
    if (group.status !== 'pending' || !group.principleId || group.artifactUnavailable || showsUnlinkedCandidateNote(group)) return [];
    const episode = exactEpisode(evidence, group.principleId);
    return group.records.filter(record => record.status === 'pending' && record.channel === 'prompt' && record.id && record.artifactId)
      .map(record => ({ group, record, episode, held: parked.ids.includes(approvalRouteId(record.id, parked.source)) }));
  });
  return choices.sort((a, b) => Number(a.held) - Number(b.held) || Number(!!b.episode) - Number(!!a.episode)
    || (Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0));
}

/** A decision is not evidence that the host used it. Only an unambiguous,
 * live record can provide a direct link for the just-read version. */
export function reviewedActivation(data: ActivationsData, principleId: string, artifactId: string) {
  if (data.status !== 'ok' || !artifactId || !principleId) return null;
  const live = data.activations.filter(item => item.channel === 'prompt' && item.status === 'active' &&
    (item.principleId === principleId || item.artifactId === artifactId));
  const [row] = live;
  return live.length === 1 && row && row.action === 'prompt_activate' && row.principleId === principleId
    && row.artifactId === artifactId && row.activationId.trim() && row.activatedAt && !row.warning
    && row.enforcement !== 'safety_isolated' ? row.activationId : null;
}

/** Keep the existing Owner identity lock reason when a reader changes layout. */
export function ownerIdentityLockReasonKey(identity: GovernanceExperienceSnapshot['readiness']['ownerIdentityConfiguration'] | undefined) {
  if (identity === undefined) return 'pages.focus.workbench.permissionsUnknown' as const;
  return identity === 'configured' ? null : 'pages.focus.ownerDecision.actionsLockedIdentity' as const;
}

export function ownerReady(experience: GovernanceExperienceSnapshot | null): boolean {
  return experience?.readiness.ownerIdentityConfiguration === 'configured'
    && experience.readiness.governanceActions.some(action => action.kind === 'principle_approval' && action.status === 'entry_conditions_met');
}

export function exactPrompt(review: ApprovalReviewData, record: Pick<ApprovalGroupRecordData, 'id' | 'artifactId'>): boolean {
  const { expectedReview, material, approval } = review;
  return expectedReview.artifactState === 'present' && expectedReview.approvalId === record.id
    && expectedReview.artifactId === record.artifactId && expectedReview.channel === 'prompt'
    && approval.status === 'pending' && material.availability === 'available'
    && material.exactBody?.kind === 'principle' && !!material.exactBody.text.trim();
}

function exactPair(refs: unknown, approvalId: string, artifactId: string): boolean {
  if (!Array.isArray(refs)) return false;
  function namesOne(kind: string, expected: string) {
    const targets = (refs as unknown[]).filter(isObject).filter(ref => ref.kind === kind);
    return targets.length === 1 && targets[0]?.relation === 'exact_id' && targets[0].id === expected;
  }
  return namesOne('approval', approvalId) && namesOne('pi_artifact', artifactId);
}

/** Never infer permission from a configured account or a sibling decision. */
export function exactSubject(view: OwnerDecisionViewCore | null, principleId: string, record: Pick<ApprovalGroupRecordData, 'id' | 'artifactId'>) {
  const { id: approvalId, artifactId } = record;
  if (!view || view.principleId !== principleId || !Array.isArray(view.decisionSubjects)) return undefined;
  const selected = view.decisionSubjects.filter(subject => subject?.key === approvalId);
  const [subject] = selected;
  if (selected.length !== 1 || !subject || subject.channel !== 'prompt' || subject.state !== 'pending'
    || subject.revisionArtifactId?.status !== 'known' || subject.revisionArtifactId.value !== artifactId
    || !exactPair(subject.targetRefs, approvalId, artifactId) || !Array.isArray(subject.materialGates)) return undefined;
  return subject;
}

export function reflectionActions(view: OwnerDecisionViewCore | null, principleId: string, record: Pick<ApprovalGroupRecordData, 'id' | 'artifactId'>): DecisionAction[] {
  const { id: approvalId, artifactId } = record;
  const subject = exactSubject(view, principleId, record);
  if (!view || !subject || !Array.isArray(view.availableActions)) return [];
  return view.availableActions.filter(action => action?.channel === 'prompt' && exactPair(action.targetRefs, approvalId, artifactId))
    .map(action => action.semantic)
    .filter((name): name is DecisionAction => name === 'approve' || name === 'reject' || name === 'edit_approval')
    .filter(name => name === 'edit_approval' || subject.materialGates.filter(gate => gate?.actionSemantic === name).length === 1 && subject.materialGates.some(gate =>
      gate?.actionSemantic === name && gate.status === 'ready' && Array.isArray(gate.requiredItems)
      && gate.requiredItems.every(item => item?.status === 'satisfied')));
}
