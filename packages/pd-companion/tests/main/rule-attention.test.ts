import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { attentionKey, diffRuleAttention, parseRuleAttention } from '../../src/lib/poller.js';
import { parseCompanionState } from '../../src/lib/state-store.js';
import { bindRuleAttention, rulePopup } from '../../src/main/rule-attention.js';

const launch = { workspaceDir: path.resolve('test-project'), url: 'http://127.0.0.1:3100', port: 3100 };
const workspaceKey = attentionKey(launch.workspaceDir);
const risk = { kind: 'restricted', eventId: 'alert:one', activationId: 'active:id' };
const target = { activationId: risk.activationId, eventKey: attentionKey(risk.eventId) };
function snapshot(items: unknown[], key = workspaceKey) {
  return { success: true, data: { attention: { workspaceKey: key, cursor: attentionKey(JSON.stringify(items)), items } } };
}

describe('Companion rule activity on the existing polling connection', () => {
  it('keeps first risks visible but silent, survives restart, merges duplicates and re-arms after resolution', () => {
    const first = diffRuleAttention(snapshot([risk]), workspaceKey, []);
    expect(first?.current).toEqual([target]);
    expect(first?.fresh).toEqual([]);
    const restored = parseCompanionState(JSON.parse(JSON.stringify({ ruleAttention: first?.marks })));
    const marks = restored.ruleAttention ?? [];
    expect(JSON.stringify(marks)).not.toContain(risk.activationId);
    expect(JSON.stringify(marks)).not.toContain(risk.eventId);
    expect(diffRuleAttention(undefined, workspaceKey, marks)).toBeUndefined();
    expect(diffRuleAttention(snapshot([risk]), workspaceKey, marks)?.changed).toBe(false);
    const more = { ...risk, activationId: 'other', eventId: 'other' };
    const next = diffRuleAttention(snapshot([risk, more, more]), workspaceKey, marks);
    expect(next?.fresh.map(item => item.activationId)).toEqual(['other']);
    const otherKey = attentionKey('other-project');
    const other = diffRuleAttention(snapshot([risk], otherKey), otherKey, marks);
    expect(other?.fresh).toEqual([]);
    expect(other?.marks).toHaveLength(2);
    const resolved = diffRuleAttention(snapshot([]), workspaceKey, marks);
    expect(diffRuleAttention(snapshot([risk]), workspaceKey, resolved?.marks ?? [])?.fresh).toEqual([target]);
  });

  it('keeps muted, unsupported and unchanged cases silent and limits the OS payload', () => {
    expect(rulePopup([target], undefined, true)).toBeUndefined();
    expect(rulePopup([target], false, true)).toBeUndefined();
    expect(rulePopup([target], true, false)).toBeUndefined();
    expect(rulePopup([], true, true)).toBeUndefined();
    const popup = rulePopup([target, target], true, true);
    expect(popup?.options).toEqual({ title: 'PD 有待查看的规则提醒', silent: true });
    expect(popup?.target).toEqual(target);
  });

  it('refuses to retire events on incomplete or oversized snapshots', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ ...risk, eventId: 'event-' + i }));
    expect(diffRuleAttention(snapshot(items), workspaceKey, [])?.current).toHaveLength(500);
    expect(diffRuleAttention(snapshot([...items, risk]), workspaceKey, [])).toBeUndefined();
    expect(diffRuleAttention({ success: true, data: {} }, workspaceKey, [])).toBeUndefined();
  });

  it('only opens a fixed local activation route after a current, authorized read', async () => {
    let body: unknown = snapshot([risk]);
    const reads: string[] = [];
    const navigation: string[] = [];
    const binding = bindRuleAttention(launch, async url => { reads.push(url); return body; }, () => true);
    const click = () => binding?.open(target, hash => navigation.push(hash));
    await binding?.poll([], result => expect(result?.current).toEqual([target]));
    expect(await click()).toBe(true);
    expect(reads).toEqual(Array(2).fill(launch.url + '/api/rule-policy/attention'));
    for (body of [undefined, { success: false }, snapshot([]), snapshot([risk], attentionKey('wrong')),
      snapshot([{ ...risk, activationId: 'other' }]), snapshot([{ ...risk, eventId: 'expired' }]),
      snapshot([{ ...risk, activationId: 'https://untrusted' }]), snapshot([risk, null]),
      snapshot([{ ...risk, kind: 'block_verdict' }])]) {
      expect(await click()).toBe(false);
    }
    expect(navigation).toEqual(['#/activation?activationId=active%3Aid']);
    expect(bindRuleAttention({ ...launch, url: launch.url + '@example.org' }, async () => body, () => true)).toBeUndefined();
  });

  it('rejects stale work after a session switch, conflicting identities and cursor mismatch', async () => {
    let active = true;
    const binding = bindRuleAttention(launch, async () => snapshot([risk]), () => active);
    const effects: string[] = [];
    const poll = binding?.poll([], () => effects.push('published'));
    const click = binding?.open(target, hash => effects.push(hash));
    active = false;
    await poll;
    expect(await click).toBe(false);
    expect(effects).toEqual([]);
    const invalid = snapshot([risk]);
    invalid.data.attention.cursor = 'f'.repeat(64);
    expect(parseRuleAttention(invalid, workspaceKey)).toBeUndefined();
    expect(parseRuleAttention(snapshot([risk, { ...risk, activationId: 'conflict' }]), workspaceKey)).toBeUndefined();
  });
});
