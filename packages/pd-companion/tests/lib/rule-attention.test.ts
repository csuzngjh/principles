import { describe, expect, it } from 'vitest';
import { parseCompanionState } from '../../src/lib/state-store.js';

const workspaceKey = 'f'.repeat(64);
const cursor = 'c'.repeat(64);
const eventKey = 'a'.repeat(64);
describe('rule notification persistence', () => {
  it('restores opt-in and isolated cursors without approval ids or sensitive payloads', () => {
    const mark = { workspaceKey, cursor, eventKeys: [eventKey] };
    const restored = parseCompanionState({
      ruleNotifications: true, ruleAttention: [{ ...mark, title: 'secret' }, { ...mark, eventKeys: ['secret'] }],
    });
    expect(restored.ruleAttention).toEqual([mark]);
    expect(restored.ruleNotifications).toBe(true);
    expect(restored.notifiedApprovalIds).toEqual([]);
    expect(JSON.stringify(restored)).not.toContain('secret');
    expect(parseCompanionState({ ruleNotifications: 'true' }).ruleNotifications).not.toBe(true);
  });
});
