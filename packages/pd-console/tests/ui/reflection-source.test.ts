import { describe, expect, it, vi } from 'vitest';
import { validateEvidenceChain } from '../../src/ui/utils/validators/evidence-chain.js';
import { approvalRouteId } from '../../src/ui/pages/review/review-items.js';
import { readReviewSession, rememberReviewAction } from '../../src/ui/pages/review/review-session.js';
import { exactEpisode, isEpisodeSource, noReflectionReason, ownerIdentityLockReasonKey, sourceKey } from '../../src/ui/pages/reflection/reflection-source.js';

const correction = {
  id: 'pain_42', sourceKind: 'user_correction', state: 'owner-reviewable', hostKind: 'codex',
  observedAt: '2026-12-12T15:56:00Z', summary: 'A generated summary',
  canonicalPainId: 'source-42', linkMode: 'canonical', runtimeTaskId: 'task-42', linkedTaskId: 'task-42',
  linkedPrincipleId: 'p1', correctionEvidence: { text: '只做审阅，不要替我改原文。', ownerManual: true },
} as const;
const projection = (row: unknown) => validateEvidenceChain({ records: [row], generatedAt: '2026-12-13T01:08:00Z' })?.records[0];

describe('Daily reflection source contract', () => {
  it('does not confuse an unavailable permission read with an invalid Owner identity', () => {
    expect(ownerIdentityLockReasonKey(undefined)).toBe('pages.focus.workbench.permissionsUnknown');
    expect(ownerIdentityLockReasonKey('missing')).toBe('pages.focus.ownerDecision.actionsLockedIdentity');
    expect(ownerIdentityLockReasonKey('invalid')).toBe('pages.focus.ownerDecision.actionsLockedIdentity');
    expect(ownerIdentityLockReasonKey('configured')).toBeNull();
  });
  it('distinguishes an unavailable store from a verified empty reading list', () => {
    const empty = { generatedAt: '2026-12-13T01:08:00Z', groups: [] };
    expect(noReflectionReason(empty, undefined)).toBe('empty');
    expect(noReflectionReason({ ...empty, note: 'state.db not found' }, undefined)).toBe('unavailable');
    expect(noReflectionReason(empty, 'Trajectory database not found')).toBe('unavailable');
    const unreadable = { principleId: 'p1', principleTitle: 'unlinked', status: 'pending', artifactUnavailable: true,
      records: [{ id: 'a', artifactId: 'b', channel: 'prompt', status: 'pending', createdAt: empty.generatedAt }] };
    expect(noReflectionReason({ ...empty, groups: [unreadable] }, undefined)).toBe('missing');
    expect(noReflectionReason({ ...empty, groups: [{ ...unreadable, records: [] }] }, undefined)).toBe('empty');
  });
  it('preserves the actual join quality and explicit Owner attribution', () => {
    expect(projection(correction)).toMatchObject(correction);
    expect(projection({ ...correction, linkMode: 'legacy' })?.linkMode).toBe('legacy');
  });
  it('does not elevate malformed metadata or claim an unverified correction is manual', () => {
    const malformed = { ...correction, linkMode: 'guessed', canonicalPainId: 2, correctionEvidence: { text: '原话', ownerManual: 'yes' } };
    expect(projection(malformed)?.linkMode).toBeUndefined();
    expect(projection(malformed)?.canonicalPainId).toBeUndefined();
    expect(projection(malformed)?.correctionEvidence?.ownerManual).toBeUndefined();
  });
  it('never attributes a nearby diagnosis, conflicting task, or unavailable text to the event', () => {
    const row = projection(correction)!;
    expect(exactEpisode([row], 'p1')).toEqual(row);
    for (const override of [
      { linkMode: 'legacy' }, { hostKind: 'unknown' }, { canonicalPainId: '' },
      { runtimeTaskId: 'other' }, { correctionEvidence: undefined }, { linkedPrincipleId: 'p2' },
    ]) {
      const bad = projection({ ...correction, ...override });
      if (bad) expect(exactEpisode([bad], 'p1')).toBeUndefined();
    }
    expect(exactEpisode([row, { ...row, id:'another', hostKind: 'workbuddy' }], 'p1')).toBeUndefined();
  });
  it('checks the actual principle lineage and keeps a new event out of the old decision', () => {
    const row = projection(correction)!;
    expect(isEpisodeSource({ principle: {id:'p1', derivedFromPainIds: ['source-42']} }, row)).toBe(true);
    expect(isEpisodeSource({ principle: {id:'p1', derivedFromPainIds: ['source-41']} }, row)).toBe(false);
    expect(isEpisodeSource({ principle: {id:'p2', derivedFromPainIds: ['source-42']} }, row)).toBe(false);
    expect(sourceKey(row)).not.toBe(sourceKey({ ...row, linkedTaskId: 'new-task' }));
    expect(sourceKey(row)).not.toContain(correction.correctionEvidence.text);
  });
  it('a held approval belongs in the same daily queue as the original item', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key), setItem: (key: string, v: string) => data.set(key,v) });
    try {
      const routeKey = approvalRouteId('id-1', null);
      const result = rememberReviewAction('defer', routeKey, [routeKey]);
      expect(result.saved).toBe(true);
      expect(readReviewSession()?.skippedIds).toEqual(['a:id-1']);
    } finally { vi.unstubAllGlobals(); }
  });
});
