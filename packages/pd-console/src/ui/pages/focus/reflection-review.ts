import type { ApprovalGroupRecordData } from '../../utils/validators.js';
import type { ApprovalReviewGuard } from '../../utils/approval-review.js';

/** The evidence page passes an exact server-issued reading reference in navigation state, never in the URL. */
export interface ReflectionReviewRef {
  approvalId: string;
  artifactId: string;
  artifactDigest: string;
}

export function readReflectionReview(search: string, state: unknown): ReflectionReviewRef | null | undefined {
  if (!new URLSearchParams(search).getAll('from').includes('reflection')) return undefined;
  if (!state || typeof state !== 'object' || !Object.hasOwn(state, 'reflectionReview')) return null;
  const ref = (state as { reflectionReview?: unknown }).reflectionReview;
  if (!ref || typeof ref !== 'object') return null;
  const fields = ref as Partial<ReflectionReviewRef>;
  const { approvalId, artifactId, artifactDigest } = fields;
  if (typeof approvalId !== 'string' || !approvalId || !Object.hasOwn(ref, 'approvalId')
    || typeof artifactId !== 'string' || !artifactId || !Object.hasOwn(ref, 'artifactId')
    || typeof artifactDigest !== 'string' || !artifactDigest || !Object.hasOwn(ref, 'artifactDigest')) return null;
  return { approvalId, artifactId, artifactDigest };
}

export function reflectionReviewMatches(
  ref: ReflectionReviewRef | null | undefined,
  record: Pick<ApprovalGroupRecordData, 'id' | 'artifactId'>,
  actual: ApprovalReviewGuard | undefined,
): boolean {
  const { id: approvalId, artifactId } = record;
  return ref === undefined || Boolean(ref && actual?.artifactState === 'present' && ref.approvalId === approvalId && actual.approvalId === approvalId
    && ref.artifactId === artifactId && ref.artifactId === actual.artifactId && ref.artifactDigest === actual.artifactDigest);
}

export function reflectionReviewTarget(review: ApprovalReviewGuard) {
  if (review.artifactState !== 'present') return null;
  const { approvalId, artifactId, artifactDigest } = review;
  const query = new URLSearchParams({ review: `approval:${approvalId}`, from: 'reflection' });
  return { to: `/workbench?${query}`, state: { reflectionReview: { approvalId, artifactId, artifactDigest } } };
}
