import type { TargetAddress } from '../../utils/console-target.js';
import { fetchApprovalReview, fetchOwnerDecisionView, fetchPrincipleDetail } from '../../api.js';
import type { EvidenceChainRecordData, ApprovalGroupRecordData } from '../../utils/validators.js';
import { isEpisodeSource, exactPrompt, exactSubject } from './reflection-source.js';

/** One association rule for the daily reading and the full review. Never
 * infer provenance from similar wording, dates, or a different revision. */
export async function readReflectionMaterial(
  principleId: string,
  record: ApprovalGroupRecordData,
  { episode, target }: { episode: EvidenceChainRecordData; target?: TargetAddress | null },
) {
  const [detail, candidate, view] = await Promise.all([
    fetchPrincipleDetail(principleId, target), fetchApprovalReview(record.id, target), fetchOwnerDecisionView(principleId, target),
  ]);
  if (!detail.success || !candidate.success || !view.success) return { kind: 'unavailable' } as const;
  if (!isEpisodeSource(detail.data, episode)) return { kind: 'missing' } as const;
  if (!exactPrompt(candidate.data, record) || !exactSubject(view.data, principleId, record)) {
    return { kind: 'changed' } as const;
  }
  return { kind: 'ready', candidate: candidate.data, view: view.data } as const;
}
