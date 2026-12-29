import { describe, expect, it } from 'vitest';
import type { OwnerDecisionViewCore, GovernanceExperienceSnapshot } from '@principles/core/runtime';
import { exactSubject, reflectionActions, ownerReady, reflectionChoices, reviewedActivation } from '../../src/ui/pages/reflection/reflection-source.js';
import { approvalRouteId } from '../../src/ui/pages/review/review-items.js';
import type { ApprovalsGroupedData } from '../../src/ui/utils/validators.js';

const target = [
  { kind: 'approval', id: 'a1', relation: 'exact_id' },
  { kind: 'pi_artifact', id: 'r1', relation: 'exact_id' },
];
const gates = ['approve', 'reject'].map(actionSemantic => ({
  actionSemantic, status: 'ready', requiredItems: [{ key: 'target_identity', status: 'satisfied' }],
}));
const subject = {
  key: 'a1', channel: 'prompt', state: 'pending', targetRefs: target,
  revisionArtifactId: { status: 'known', value: 'r1' }, materialGates: gates,
};
function view(subjects: unknown[] = [subject], refs: unknown[] = target) {
  return { principleId: 'p1', decisionSubjects: subjects,
    availableActions: ['approve', 'reject'].map(semantic => ({ semantic, channel: 'prompt', targetRefs: refs })),
  } as unknown as OwnerDecisionViewCore;
}
const actions = (snapshot: OwnerDecisionViewCore) => reflectionActions(snapshot, 'p1', { id: 'a1', artifactId: 'r1' });

describe('Reflection decisions are bound to a single source and exact action', () => {
  it('does not attach another version’s status or treat an unavailable result as active', () => {
    const active = { activationId: 'active:1', artifactId: 'r1', principleId: 'p1', channel: 'prompt',
      action: 'prompt_activate', targetRef: 'ledger://p1', activatedAt: '2026-12-13T02:00:00Z', status: 'active' };
    const match = (activations: typeof active[], status = 'ok') =>
      reviewedActivation({ status, activations }, 'p1', 'r1');
    expect(match([active])).toBe(active.activationId);
    expect(match([{ ...active, artifactId: 'prior', status: 'deactivated' }, active])).toBe(active.activationId);
    expect(match([active], 'degraded')).toBeNull();
    expect(match([{ ...active, status: 'deactivated' }])).toBeNull();
    expect(match([{ ...active, principleId: 'p2' }])).toBeNull();
    expect(match([{ ...active, artifactId: 'r2' }])).toBeNull();
    expect(match([active, { ...active, artifactId: 'other-live' }])).toBeNull();
    expect(match([{ ...active, channel: 'code_tool_hook' }])).toBeNull();
  });
  it('requires owner identity and an available principle approval entry, not a RuleCode capability', () => {
    const ready = (ownerIdentityConfiguration: string, kind: string, status: string) => ownerReady({
      readiness: { ownerIdentityConfiguration, governanceActions: [{ kind, status }] },
    } as unknown as GovernanceExperienceSnapshot);
    expect(ownerReady(null)).toBe(false);
    expect(ready('configured', 'principle_approval', 'entry_conditions_met')).toBe(true);
    expect(ready('missing', 'principle_approval', 'entry_conditions_met')).toBe(false);
    expect(ready('configured', 'rulecode_owner_decision', 'entry_conditions_met')).toBe(false);
    expect(ready('configured', 'principle_approval', 'blocked')).toBe(false);
  });

  it('never borrows a sibling action on the same principle', () => {
    expect(actions(view())).toEqual(['approve', 'reject']);
    for (const refs of [
      target.slice(0, 1), [...target, target[1]],
      [target[0], { ...target[1], id: 'other' }], [{ ...target[0], id: 'sibling' }, target[1]],
      [{ ...target[0], relation: 'inferred' }, target[1]],
    ]) {
      expect(actions(view([subject], refs))).toEqual([]);
      expect(actions(view([{ ...subject, targetRefs: refs }]))).toEqual([]);
    }
    expect(exactSubject(view(), 'another-principle', { id: 'a1', artifactId: 'r1' })).toBeUndefined();
  });

  it('requires a single pending prompt subject with a known exact revision', () => {
    for (const subjects of [[], [subject, subject], [null], [{ ...subject, channel: 'code_tool_hook' }],
      [{ ...subject, state: 'rejected' }], [{ ...subject, revisionArtifactId: { status: 'unknown' } }],
      [{ ...subject, revisionArtifactId: { status: 'known', value: 'r2' } }]]) {
      expect(actions(view(subjects))).toEqual([]);
    }
  });

  it('keeps an independently authorized refusal when approval requirements are incomplete', () => {
    const incomplete = { ...gates[0], requiredItems: [{ status: 'missing' }] };
    expect(actions(view([{ ...subject, materialGates: [incomplete, gates[1]] }]))).toEqual(['reject']);
    expect(actions(view([{ ...subject, materialGates: [gates[0]] }]))).toEqual(['approve']);
    expect(actions(view([{ ...subject, materialGates: [] }]))).toEqual([]);
  });

  it('returns the deferred card later without swallowing unrelated, newer cards or RuleCode', () => {
    const record = { id: 'a1', artifactId: 'r1', channel: 'prompt', createdAt: '2026-12-12T10:00:00Z', status: 'pending' };
    const groups = [{ principleId: 'p1', principleTitle: '保留原文', status: 'pending', records: [
      record, { ...record, id: 'a2', createdAt: '2026-12-11T10:00:00Z' },
      { ...record, channel: 'code_tool_hook', id: 'rule' }, { ...record, id: 'done', status: 'approved' },
    ] }];
    const choices = reflectionChoices({ groups, generatedAt: record.createdAt } as ApprovalsGroupedData, [], { ids: [approvalRouteId('a1', null)], source: null });
    expect(choices.map(item => [item.record.id, item.held])).toEqual([['a2', false], ['a1', true]]);
  });
});
