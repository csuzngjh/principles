import { expect, it } from 'vitest';
import { attentionKey } from '../../src/lib/poller.js';
import { parseCompanionState } from '../../src/lib/state-store.js';
import { tryParseConsoleOpenOutput } from '../../src/lib/launch-result.js';
import { applyReadings, bindNoticePolling, noticeTargets, type NoticeRead, type TargetReading } from '../../src/main/notice-targets.js';

const ref = (n: number) => 'ws_' + String(n).repeat(24);
const rev = (n: number) => 'bind_' + String(n).repeat(24);
const base = 'http://127.0.0.1:3100';
const launch = tryParseConsoleOpenOutput(JSON.stringify({ status: 'started', url: base, pageUrl: base + '/?lang=en', port: 3100,
  host: '127.0.0.1', workspaceDir: '', scopeMode: 'aggregate', installationId: 'inst_' + '1'.repeat(24), instanceId: '1-2026-09-30' }))!;
const health = { success: true, data: { instance: { scopeMode: 'aggregate', aggregationProtocolVersion: 1, installationId: launch.installationId,
  instanceId: launch.instanceId, bindingRevision: rev(9) } } };
const catalog = { success: true, data: { aggregationProtocolVersion: 1, status: 'ready', bindingRevision: rev(9), targets: [1,2].map(n =>
  ({ workspaceRef: ref(n), bindingRevision: rev(n), ruleWorkspaceKey: attentionKey(String(n)), readable: true, conflict: false, hostKinds: n === 1 ? ['codex','openclaw'] : ['workbuddy'] })) } };
const approvals = (ids: string[]) => ({ pendingCount: ids.length, approvalIds: ids });
const rows = (a: string[] | null, b: string[]) => noticeTargets(launch, health, catalog)!.map((target, i) =>
  ({ target, approvals: i === 0 && a === null ? undefined : approvals(i === 0 ? a! : b), rules: undefined }));
const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i));

it('keeps empty and populated baselines independent across targets, failures, and restart', () => {
  const first = applyReadings({}, rows([], []));
  expect(first.fresh).toEqual([]);
  const again = applyReadings(parseCompanionState(JSON.parse(JSON.stringify({noticeBaselines:first.next}))).noticeBaselines!, rows(['same'], ['same']));
  expect(again.fresh.map(n => n.target.ref)).toEqual([ref(1),ref(2)]);
  const failure = applyReadings(again.next, rows(null,['same','more']));
  expect(failure.fresh.map(n=>n.target.ref)).toEqual([ref(2)]);
  expect(applyReadings(failure.next, rows(['same','after failure'],['same','more'])).fresh.map(n=>n.target.ref)).toEqual([ref(1)]);
});
it('independently caps each binding and silently rebaselines when below cap again', () => {
  const initial = applyReadings({}, rows(ids(300),ids(300)));
  expect(applyReadings(initial.next, rows(ids(300),ids(300))).fresh).toEqual([]);
  const many = applyReadings(initial.next,rows(ids(501),ids(300)));
  expect(many.fresh).toMatchObject([{ kind:'approval',count:501,countOnly:true }]);
  expect(Object.values(many.next)[0]?.approvals?.ids).toBeUndefined();
  expect(applyReadings(many.next,rows(ids(501),ids(300))).fresh).toEqual([]);
  expect(applyReadings(many.next,rows(ids(499),ids(300))).fresh).toEqual([]);
});
it('verifies the instance and returned binding, rechecks current identity on a click and builds actual targeted routes', async () => {
  const target = noticeTargets(launch,health,catalog)![0]!;
  let live = true;
  let validEcho = true;
  let id = 'new/item';
  const read: NoticeRead = async (url,headers) => {
    if (url.endsWith('/api/health')) return {body: live ? health : undefined};
    if (url.endsWith('/api/console/targets')) return {body: catalog};
    const current = catalog.data.targets.find(row => row.workspaceRef === headers?.['x-pd-workspace-ref'])!;
    const items = [{kind:'restricted',eventId:'event',activationId:'activation'}];
    return {ref:validEcho ? current.workspaceRef : 'stale',revision:current.bindingRevision,
      body:{success:true,data: url.includes('/approvals?') ? {items:[{approvalId:id,status:'pending'}],total:1,stats:{pending:1}}
        : {attention:{items, workspaceKey:current.ruleWorkspaceKey, cursor:attentionKey(JSON.stringify(items))}}}};
  };
  const binding = bindNoticePolling(launch,read,()=>true);
  let result: TargetReading[] = [];
  await binding.poll(items=>{ result=items; },()=>{});
  expect(result).toHaveLength(2);
  expect(result[0]?.rules?.current).toHaveLength(1);
  const note = {kind:'approval' as const, target, ids:[id], count:1, countOnly:false};
  const url = new URL((await binding.open(note))!);
  expect([url.searchParams.get('workspaceRef'),url.searchParams.get('lang'),decodeURIComponent(url.hash)]).toEqual([ref(1),'en','#/review/'+ref(1)+'.a:new/item']);
  expect(new URL((await binding.open({...note,ids:[id,'other']}))!).hash).toBe('#/focus');
  expect(new URL((await binding.open({kind:'rule',target,rule:result[0]!.rules!.current[0]!}))!).hash).toBe('#/activation?activationId=activation');
  id='closed'; expect(await binding.open(note)).toBeUndefined();
  validEcho=false; await binding.poll(items=>{ result=items; },()=>{});
  expect(result.every(r=>!r.approvals && !r.rules)).toBe(true);
  live=false; expect(await binding.open(note)).toBeUndefined();
});
