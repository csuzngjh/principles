import { describe, expect, it } from 'vitest';
import type { ApprovalReviewGuard } from '../../src/ui/utils/approval-review.js';
import { readReflectionReview, reflectionReviewMatches, reflectionReviewTarget } from '../../src/ui/pages/focus/reflection-review.js';

const actual = {schemaVersion: 'approval-review', channel: 'prompt', artifactState: 'present', approvalId: 'approval-1', artifactId: 'artifact-1', artifactDigest: 'hash-1'} as const satisfies ApprovalReviewGuard;
const ref = {approvalId: 'approval-1', artifactId: 'artifact-1', artifactDigest: 'hash-1'};

describe('Reflection exact-version review', () => {
  it('hands off only the exact review, without leaking the reference into the URL', () => {
    const link = reflectionReviewTarget(actual);
    expect(link?.to).toBe('/workbench?review=approval%3Aapproval-1&from=reflection');
    expect(readReflectionReview('?from=reflection', link?.state)).toEqual(ref);
    expect(reflectionReviewTarget({...actual, artifactState:'missing'})).toBeNull();
  });

  it('preserves ordinary direct links when no Reflection marker is present', () => {
    expect(reflectionReviewMatches(readReflectionReview('?review=a', null), { id: 'another', artifactId: 'another' }, undefined)).toBe(true);
  });

  it('fails closed for a missing or inherited reference, and any different version or review', () => {
    expect(readReflectionReview('?from=other&from=reflection', null)).toBeNull();
    expect(readReflectionReview('?from=reflection', Object.create({reflectionReview:ref}))).toBeNull();
    expect(readReflectionReview('?from=reflection', {reflectionReview: Object.create(ref)})).toBeNull();
    expect(reflectionReviewMatches(null, { id: 'approval-1', artifactId: 'artifact-1' }, actual)).toBe(false);
    expect(reflectionReviewMatches(ref, { id: 'approval-1', artifactId: 'artifact-1' }, actual)).toBe(true);
    expect(reflectionReviewMatches(ref, { id: 'approval-1', artifactId: 'artifact-1' }, {...actual, artifactDigest:'hash-2'})).toBe(false);
    expect(reflectionReviewMatches(ref, { id: 'approval-1', artifactId: 'artifact-1' }, {...actual, approvalId:'approval-2'})).toBe(false);
    expect(reflectionReviewMatches(ref, { id: 'approval-1', artifactId: 'artifact-2' }, actual)).toBe(false);
    expect(reflectionReviewMatches(ref, { id: 'approval-1', artifactId: 'artifact-1' }, {...actual, artifactState:'missing'})).toBe(false);
  });
});
