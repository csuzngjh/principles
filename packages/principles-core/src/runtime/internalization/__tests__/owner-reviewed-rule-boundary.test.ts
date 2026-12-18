import { describe, expect, it } from 'vitest';
import { interpretOwnerReviewedRuleBoundary } from '../rule-policy/owner-reviewed-rule-boundary.js';

describe('interpretOwnerReviewedRuleBoundary', () => {
  it('keeps the exact reviewed threshold including repeated writes in either locale', () => {
    expect(interpretOwnerReviewedRuleBoundary(
      'If this write leaves at least 3 distinct PD-recorded file targets, even on a reused target, this session must already have an impact investigation record before writing.',
    )).toMatchObject({ schema: 'owner-reviewed-rule-boundary.v1', family: 'record_investigation_before_nth_pd_known_write_target', threshold: 3 });
    expect(interpretOwnerReviewedRuleBoundary(
      '本次写入计入后，若本次会话内 PD 可确认的不同写入目标总数达到或超过 3（含再次写入已计入的目标），写入前须已在本次会话记录影响调查。',
    )).toMatchObject({ schema: 'owner-reviewed-rule-boundary.v1', family: 'record_investigation_before_nth_pd_known_write_target', threshold: 3 });
  });

  it.each([
    'When a PD-recorded write action would reach 3 distinct recorded file targets in this session, record an impact investigation before writing.',
    'Before committing to version control, verify after the latest file change in this session.',
    'If this write leaves at least 3 distinct PD-recorded file targets, this session must already have an impact investigation record before writing.',
    '不要求调查影响。',
  ])('does not convert ambiguous or unsupported approval prose into authority', (statement) => {
    expect(interpretOwnerReviewedRuleBoundary(statement)).toBeNull();
  });
});
