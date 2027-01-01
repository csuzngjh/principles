import { describe, expect, it } from 'vitest';
import { parseCompanionState } from '../../src/lib/state-store.js';

const workspaceKey = 'f'.repeat(64);
const cursor = 'c'.repeat(64);
const eventKey = 'a'.repeat(64);
describe('rule notification persistence', () => {
  it('restores opt-in and isolated cursors without approval ids or sensitive payloads', () => {
    const key = 'inst_' + 'a'.repeat(24) + '/single/' + workspaceKey;
    const rules = { cursor, eventKeys: [eventKey] };
    const restored = parseCompanionState({
      ruleNotifications: true, noticeBaselines: { [key]:{ rules:{ ...rules,title:'secret' } }, invalid:{ rules:{ ...rules,eventKeys:['secret'] } } },
      ruleAttention:[{workspaceKey,cursor,eventKeys:[eventKey]}], notifiedApprovalIds:['legacy'],
    });
    expect(restored.noticeBaselines).toEqual({[key]:{rules}});
    expect(restored).not.toHaveProperty('ruleAttention');
    expect(restored.ruleNotifications).toBe(true);
    expect(restored).not.toHaveProperty('notifiedApprovalIds');
    expect(JSON.stringify(restored)).not.toContain('secret');
    expect(parseCompanionState({ ruleNotifications: 'true' }).ruleNotifications).not.toBe(true);
    expect(parseCompanionState({}).ruleNotifications).toBeUndefined();
    expect(parseCompanionState({ ruleNotifications: false }).ruleNotifications).toBe(false);
  });
});
