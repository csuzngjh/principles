import { describe, expect, it } from 'vitest';
import { parseDispositionAttention } from '../../src/lib/poller.js';

describe('parseDispositionAttention', () => {
  it('accepts only requires_owner items and deduplicates by stable key', () => {
    const item = {
      key: 'approval/a1::requires_owner::art-1',
      subject: 'approval/a1',
      disposition: 'requires_owner',
      reasonCode: 'pending_approval',
      evidenceRevision: 'art-1',
      nextAction: 'Review approval',
      ownerAction: { actionId: 'review_approval', label: '前往审批', surface: 'approvals' },
    };
    const parsed = parseDispositionAttention({
      success: true,
      data: {
        attention: [
          item,
          item, // duplicate
          { ...item, key: 'scribe::wait', subject: 'task/scribe-1', disposition: 'wait_for_change' },
        ],
      },
    });
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0]?.subject).toBe('approval/a1');
  });

  it('returns undefined on malformed payloads', () => {
    expect(parseDispositionAttention({ success: false })).toBeUndefined();
    expect(parseDispositionAttention({ success: true, data: {} })).toBeUndefined();
  });
});
