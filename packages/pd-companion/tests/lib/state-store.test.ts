import { describe, it, expect } from 'vitest';
import {
  defaultCompanionState,
  markUpdateNotified,
  parseCompanionState,
  NOTIFIED_IDS_CAP,
} from '../../src/lib/state-store.js';

describe('parseCompanionState (rc-1/rc-4: validate untrusted file content)', () => {
  it('returns defaults for non-object input', () => {
    const s = parseCompanionState('nope');
    expect(s).toEqual(defaultCompanionState());
    expect(parseCompanionState(null)).toEqual(defaultCompanionState());
  });

  it('keeps valid string arrays and drops non-string elements', () => {
    const s = parseCompanionState({
      notifiedApprovalIds: ['a', 42, 'b', null],
      notifiedUpdateVersions: ['1.0.0', true],
      firstRunNoticeShown: true,
      workspaceOverride: 'D:\\ws',
    });
    expect(s).not.toHaveProperty('notifiedApprovalIds');
    expect(s.notifiedUpdateVersions).toEqual(['1.0.0']);
    expect(s.firstRunNoticeShown).toBe(true);
    expect(s.workspaceOverride).toBe('D:\\ws');
  });

  it('drops workspaceOverride when empty or non-string', () => {
    expect(parseCompanionState({ workspaceOverride: '' }).workspaceOverride).toBeUndefined();
    expect(parseCompanionState({ workspaceOverride: 5 }).workspaceOverride).toBeUndefined();
  });

  it('drops a legacy encrypted Console token payload (credential removed)', () => {
    const parsed = parseCompanionState({ encryptedConsoleToken: 'base64-ciphertext' }) as Record<string, unknown>;
    expect(parsed.encryptedConsoleToken).toBeUndefined();
  });

  it('rejects out-of-bound or ambiguous scoped snapshots without erasing an independently valid type', () => {
    const key = 'inst_' + 'a'.repeat(24) + '/single/' + 'b'.repeat(64);
    const rules = { cursor: 'c'.repeat(64), eventKeys: ['d'.repeat(64)] };
    const valid = { approvals: { count: 2, ids: ['a','b'] }, rules };
    for (const invalid of [{ count:2,ids:['a','a'] },{ count:2,ids:['a'] },{ count:1,ids:[''] },
      { count:NOTIFIED_IDS_CAP+1,ids:Array.from({length:NOTIFIED_IDS_CAP+1},(_,i)=>String(i)) }]) {
      const state = parseCompanionState({noticeBaselines:{[key]:{approvals:invalid,rules}}});
      expect(state.noticeBaselines?.[key]).toEqual({rules});
    }
    expect(parseCompanionState({noticeBaselines:{[key]:valid}}).noticeBaselines?.[key]).toEqual(valid);
    expect(parseCompanionState({noticeBaselines:{[key]:{approvals:{count:501}}}}).noticeBaselines?.[key]).toEqual({approvals:{count:501}});
  });
});

describe('markUpdateNotified', () => {
  it('is idempotent per version', () => {
    let s = defaultCompanionState();
    s = markUpdateNotified(s, '1.2.0');
    const again = markUpdateNotified(s, '1.2.0');
    expect(again).toBe(s);
    expect(s.notifiedUpdateVersions).toEqual(['1.2.0']);
  });
});
