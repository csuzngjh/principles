import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { attentionKey, parseRuleAttention } from '../../src/lib/poller.js';
import { parseCompanionState } from '../../src/lib/state-store.js';
import { applyReadings, bindNoticePolling, noticeTargets, type NoticeRead, type TargetReading } from '../../src/main/notice-targets.js';
import { rulePopup } from '../../src/main/rule-attention.js';

const launch = { status:'started' as const, scopeMode:'single' as const, host:'127.0.0.1', reused:false,browserOpened:false,
  installationId:'inst_'+'a'.repeat(24), instanceId:'test',workspaceDir: path.resolve('test-project'), url: 'http://127.0.0.1:3100', port: 3100 };
const health = { success:true,data:{instance:{...launch,aggregationProtocolVersion:1}} };
const target = noticeTargets(launch,health)![0]!;
const key = target.workspaceKey;
const risk = { kind:'restricted', eventId:'alert:one', activationId:'active:id', title:'先调查影响', approvedAt:'2027-01-01T00:00:00.000Z', host:'codex' };
const rule = { activationId:risk.activationId,eventKey:attentionKey(risk.eventId), kind:'restricted' as const, title:risk.title, approvedAt:risk.approvedAt, host:risk.host };
function snapshot(items:unknown[],workspaceKey=key) {
  return {success:true,data:{attention:{workspaceKey,cursor:attentionKey(JSON.stringify(items)),items}}};
}
function reading(items:unknown[] | undefined): TargetReading[] {
  return [{target, approvals:undefined, rules:items === undefined ? undefined : parseRuleAttention(snapshot(items),key)}];
}

describe('Companion rule activity on the verified notification connection', () => {
  it('keeps initial rules visible and silent and deduplicates across restart, missing projections and repeated rows', () => {
    const first = applyReadings({},reading([risk]));
    expect(first.currentRules).toEqual([{kind:'rule',target,rule}]);
    expect(first.fresh).toEqual([]);
    const restored = parseCompanionState(JSON.parse(JSON.stringify({noticeBaselines:first.next}))).noticeBaselines!;
    expect(JSON.stringify(restored)).not.toContain(risk.activationId);
    expect(JSON.stringify(restored)).not.toContain(risk.eventId);
    const unread = applyReadings(restored,reading(undefined));
    expect(unread.next).toEqual(restored);
    expect(unread.partialRules).toBe(true);
    const more = { ...risk, activationId:'other',eventId:'other' };
    const next = applyReadings(unread.next,reading([risk,more,more]));
    expect(next.fresh).toMatchObject([{kind:'rule',rule:{activationId:'other'}}]);
    expect(applyReadings(next.next,reading([risk,more])).fresh).toEqual([]);
    const resolved = applyReadings(restored,reading([]));
    expect(applyReadings(resolved.next,reading([risk])).fresh).toEqual(first.currentRules);
  });
  it('does not leak model fields into notifications; quiet preferences and unsupported OS never pop', () => {
    expect(rulePopup([rule],false,true)).toBeUndefined();
    expect(rulePopup([rule],true,false)).toBeUndefined();
    expect(rulePopup([rule],undefined,false)).toBeUndefined();
    expect(rulePopup([],true,true)).toBeUndefined();
    expect(rulePopup([rule,rule],undefined,true)).toEqual({target:rule,options:{title:'PD 有待查看的规则提醒',body:'先调查影响 当前无法按批准的方式执行 · 2027-01-01T00:00:00.000Z · codex',silent:true}});
    expect(rulePopup([{...rule,kind:'blocked'}],true,true)?.options.body).toContain('首次拦截');
  });
  it('uses the producer Unicode code-point title bound without losing other notices', () => {
    const full = '🚀'.repeat(160);
    const long = {...risk,eventId:'event-unicode',title:full};
    expect(parseRuleAttention(snapshot([risk,long]),key)?.current.map(item=>item.title)).toEqual([risk.title,full]);
    expect(parseRuleAttention(snapshot([risk,{...long,title:full+'🚀'}]),key)).toBeUndefined();
  });
  it('does not retire a valid snapshot on cap, missing fields, cursor mismatch or conflicting identities', () => {
    const items = Array.from({length:500},(_,i)=>({...risk,eventId:'event-'+i}));
    expect(parseRuleAttention(snapshot(items),key)?.current).toHaveLength(500);
    const stale = snapshot([risk]); stale.data.attention.cursor='f'.repeat(64);
    for (const body of [snapshot([...items,risk]),{success:true,data:{}},stale,snapshot([risk,{...risk,activationId:'conflict'}])])
      expect(parseRuleAttention(body,key)).toBeUndefined();
  });
  it('rechecks every click, refuses invalid/expired projections and never fetches a foreign base', async () => {
    let body:unknown=snapshot([risk]); let calls=0;
    const read:NoticeRead = async url => { calls++; return {body:url.endsWith('/health') ? health : body}; };
    const bind=bindNoticePolling(launch,read,()=>true);
    const click=()=>bind.open({kind:'rule',target,rule});
    expect(await click()).toBe(launch.url+'/#/activation?activationId=active%3Aid');
    for (body of [undefined,{success:false},snapshot([]),snapshot([risk],attentionKey('other')),snapshot([{...risk,activationId:'different'}]),
      snapshot([{...risk,eventId:'expired'}]),snapshot([{...risk,activationId:'https://untrusted'}]),snapshot([risk,null]),snapshot([{...risk,kind:'block_verdict'}])]) {
      expect(await click()).toBeUndefined();
    }
    const was=calls;
    await bindNoticePolling({...launch,url:launch.url+'@example.org'},read,()=>true).poll(()=>{throw Error('wrong base');},()=>{});
    expect(calls).toBe(was);
  });
  it('does not publish after the supervisor generation disappears, including clicks already underway', async () => {
    let active=true;
    const bind=bindNoticePolling(launch,async url=>({body:url.endsWith('/health') ? health : snapshot([risk])}),()=>active);
    const writes:unknown[]=[];
    const poll=bind.poll(result=>writes.push(result),()=>{});
    const click=bind.open({kind:'rule',target,rule});
    active=false;
    await poll;
    expect(await click).toBeUndefined();
    expect(writes).toEqual([]);
  });
});
