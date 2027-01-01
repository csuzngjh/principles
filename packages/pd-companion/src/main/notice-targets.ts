import * as path from 'node:path';
import { BINDING_REVISION_PATTERN, CONSOLE_AGGREGATION_PROTOCOL_VERSION, WORKSPACE_REF_PATTERN } from '@principles/install-layout';
import { pageToOpen, type ConsoleOpenResult } from '../lib/launch-result.js';
import { attentionKey, parseApprovalsResponse, parseRuleAttention, parseDispositionAttention, type RuleNotice, type DispositionNotice, diffPendingApprovals } from '../lib/poller.js';
import { isDigest, NOTIFIED_IDS_CAP, type NoticeBaseline, type CompanionState } from '../lib/state-store.js';

export interface NoticeTarget { key: string; workspaceKey: string; unreadable?: boolean; ref?: string; revision?: string }
export interface NoticeReply { body?: unknown; ref?: string | null; revision?: string | null; refused?: boolean }
export type NoticeRead = (url: string, headers?: Record<string, string>) => Promise<NoticeReply>;
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function data(body: unknown) {
  return record(body) && body.success === true && record(body.data) ? body.data : undefined;
}
export function verifiedInstance(launch: ConsoleOpenResult, body: unknown): boolean {
  const instance = data(body)?.instance;
  return launch.url === `http://127.0.0.1:${launch.port}` && Boolean(launch.installationId && launch.instanceId && launch.scopeMode)
    && record(instance) && instance.aggregationProtocolVersion === CONSOLE_AGGREGATION_PROTOCOL_VERSION
    && instance.installationId === launch.installationId && instance.instanceId === launch.instanceId && instance.scopeMode === launch.scopeMode
    && (launch.scopeMode === 'aggregate' || (path.isAbsolute(launch.workspaceDir) && typeof instance.workspaceDir === 'string'
      && path.isAbsolute(instance.workspaceDir) && path.resolve(launch.workspaceDir) === path.resolve(instance.workspaceDir)));
}
export function noticeTargets(launch: ConsoleOpenResult, health: unknown, catalog?: unknown): NoticeTarget[] | undefined {
  if (!verifiedInstance(launch, health)) return undefined;
  if (launch.scopeMode === 'single') {
    const workspaceKey = attentionKey(path.resolve(launch.workspaceDir));
    return [{ key: `${launch.installationId}/single/${workspaceKey}`, workspaceKey }];
  }
  const value = data(catalog);
  const instance = data(health)?.instance;
  if (!value || !record(instance) || value.aggregationProtocolVersion !== CONSOLE_AGGREGATION_PROTOCOL_VERSION || value.status !== 'ready'
    || typeof value.bindingRevision !== 'string' || !BINDING_REVISION_PATTERN.test(value.bindingRevision)
    || value.bindingRevision !== instance.bindingRevision || !Array.isArray(value.targets)) return undefined;
  const targets: NoticeTarget[] = [];
  const seen = new Set<string>();
  for (const row of value.targets) {
    if (!record(row) || typeof row.workspaceRef !== 'string' || !WORKSPACE_REF_PATTERN.test(row.workspaceRef)
      || seen.has(row.workspaceRef) || typeof row.readable !== 'boolean' || typeof row.conflict !== 'boolean') return undefined;
    seen.add(row.workspaceRef);
    if (launch.workspaceRef && launch.workspaceRef !== row.workspaceRef) continue;
    if (typeof row.bindingRevision !== 'string' || !BINDING_REVISION_PATTERN.test(row.bindingRevision)) return undefined;
    if (launch.workspaceRef && launch.bindingRevision !== row.bindingRevision) continue;
    targets.push({ key: `${launch.installationId}/${row.workspaceRef}/${row.bindingRevision}`,
      workspaceKey: isDigest(row.ruleWorkspaceKey) ? row.ruleWorkspaceKey : '', unreadable: !row.readable || row.conflict, ref: row.workspaceRef, revision: row.bindingRevision });
  }
  return targets;
}
export async function readNoticeTarget(launch: ConsoleOpenResult, read: NoticeRead, target: NoticeTarget) {
  if (target.unreadable) return { target, approvals: undefined, rules: undefined, disposition: undefined };
  const headers = target.ref && target.revision ? { 'x-pd-workspace-ref': target.ref, 'x-pd-binding-revision': target.revision } : undefined;
  const get = async (route: string) => {
    const reply = await read(launch.url + route, headers);
    return !target.ref || (reply.ref === target.ref && reply.revision === target.revision) ? reply.body : undefined;
  };
  const [approvals, rules, dispositionBody] = await Promise.all([
    get('/api/approvals?status=pending&pageSize=0'),
    get('/api/rule-policy/attention'),
    get('/api/governance/evidence-disposition?surface=companion').catch(() => undefined),
  ]);
  return {
    target,
    approvals: parseApprovalsResponse(approvals),
    rules: parseRuleAttention(rules, target.workspaceKey),
    disposition: parseDispositionAttention(dispositionBody),
  };
}
export function noticeAddress(launch: ConsoleOpenResult, target: NoticeTarget, route: string): string {
  const url = new URL(pageToOpen(launch));
  if (target.ref) url.searchParams.set('workspaceRef', target.ref);
  else url.searchParams.delete('workspaceRef');
  url.hash = route;
  return url.href;
}

export type TargetReading = Awaited<ReturnType<typeof readNoticeTarget>>;
export type ScopedNotice =
  | { target: NoticeTarget; kind: 'approval'; ids: string[]; count: number; countOnly: boolean }
  | { target: NoticeTarget; kind: 'rule'; rule: RuleNotice }
  | { target: NoticeTarget; kind: 'disposition'; disposition: DispositionNotice };

export function applyReadings(previous: Record<string, NoticeBaseline>, readings: TargetReading[], catalogScope?: Pick<ConsoleOpenResult, 'scopeMode' | 'installationId' | 'workspaceRef'>) {
  const next: Record<string, NoticeBaseline> = { ...previous };
  if (catalogScope?.scopeMode === 'aggregate' && catalogScope.installationId) {
    const allowed = new Set(readings.map(row => row.target.key));
    const scope = catalogScope.installationId + '/' + (catalogScope.workspaceRef ? catalogScope.workspaceRef + '/' : 'ws_');
    for (const key of Object.keys(next)) if (key.startsWith(scope) && !allowed.has(key)) delete next[key];
  }
  const fresh: ScopedNotice[] = [];
  const currentRules: ScopedNotice[] = [];
  let partialRules = false;
  for (const { target, approvals, rules, disposition } of readings) {
    const old = previous[target.key];
    const mark = { ...old };
    if (approvals) {
      const { pendingCount: count, approvalIds: ids } = approvals;
      const overflow = count > NOTIFIED_IDS_CAP;
      mark.approvals = overflow ? { count } : { count, ids };
      const known = old?.approvals?.ids ? new Set(old.approvals.ids) : undefined;
      const added = !overflow && known ? diffPendingApprovals({ hasBaseline: true, knownIds: known, snapshotIds: ids }).notifyIds : [];
      if (added.length || (overflow && old?.approvals && count !== old.approvals.count)) {
        fresh.push({ target, kind: 'approval', ids: added, count, countOnly: overflow });
      }
    }
    if (rules) {
      const known = old?.rules ? new Set(old.rules.eventKeys) : undefined;
      for (const rule of rules.current) {
        const notice: ScopedNotice = { target, kind: 'rule', rule };
        currentRules.push(notice);
        if (known && !known.has(rule.eventKey)) fresh.push(notice);
      }
      mark.rules = { cursor: rules.cursor, eventKeys: rules.current.map(item => item.eventKey) };
    } else partialRules = true;
    if (disposition !== undefined) {
      // Only genuine Owner-actionable dispositions may trigger notifications;
      // system_waiting / engineering items never disturb the Owner.
      const ownerItems = disposition.filter((item) => item.disposition === 'requires_owner');
      const knownSubjects = old?.dispositions ? new Set(old.dispositions.subjects) : undefined;
      const uniqueSubjects: string[] = [];
      const seenSubjects = new Set<string>();
      for (const item of ownerItems) {
        if (seenSubjects.has(item.subject)) continue;
        seenSubjects.add(item.subject);
        if (uniqueSubjects.length < NOTIFIED_IDS_CAP) uniqueSubjects.push(item.subject);
        if (knownSubjects && !knownSubjects.has(item.subject)) {
          fresh.push({ target, kind: 'disposition', disposition: item });
        }
      }
      mark.dispositions = { subjects: uniqueSubjects };
    }
    if (mark.approvals || mark.rules || mark.dispositions) next[target.key] = mark;
  }
  return { next, fresh, currentRules, partialRules };
}

// Only durable baselines may produce a system notification. A failed save is retryable.
export function acceptReadings(input: {
  state: CompanionState;
  readings: TargetReading[];
  scope: ConsoleOpenResult;
  save: (state: CompanionState) => boolean;
}) {
  const { state, readings, scope, save } = input;
  const {next, fresh, currentRules, partialRules} = applyReadings(state.noticeBaselines ?? {}, readings, scope);
  if (JSON.stringify(next) === JSON.stringify(state.noticeBaselines))
    return {state, fresh:[], currentRules, partialRules, failed:false};
  const candidate = { ...state, noticeBaselines:next };
  if (!save(candidate)) return {state, fresh:[], currentRules, partialRules, failed:true};
  return {state:candidate, fresh, currentRules, partialRules, failed:false};
}

export function bindNoticePolling(launch: ConsoleOpenResult, read: NoticeRead, active: () => boolean) {
  let busy = false;
  async function targets() {
    if (!active() || launch.url !== `http://127.0.0.1:${launch.port}`) return undefined;
    const health = await read(launch.url + '/api/health');
    if (!active() || !verifiedInstance(launch, health.body)) return undefined;
    const catalog = launch.scopeMode === 'aggregate' ? await read(launch.url + '/api/console/targets') : undefined;
    return active() ? noticeTargets(launch, health.body, catalog?.body) : undefined;
  }
  return {
    async poll(onResult: (items: TargetReading[], scope: ConsoleOpenResult) => void, onHealth: (refused: boolean) => void, unavailable: () => void = () => undefined) {
      if (!active() || busy || launch.url !== `http://127.0.0.1:${launch.port}`) return;
      busy = true;
      try {
        const health = await read(launch.url + '/api/health');
        if (!active()) return;
        onHealth(health.refused === true);
        if (!verifiedInstance(launch, health.body)) { unavailable(); return; }
        const catalog = launch.scopeMode === 'aggregate' ? await read(launch.url + '/api/console/targets') : undefined;
        const list = noticeTargets(launch, health.body, catalog?.body);
        if (!active()) return;
        if (!list) { unavailable(); return; }
        const results = await Promise.all(list.map(target => readNoticeTarget(launch, read, target)));
        // An instance (including on the same port) or target generation may have changed mid-batch.
        const last = await targets();
        if (!active()) return;
        if (!last) { unavailable(); return; }
        const seen = new Map(results.map(result => [result.target.key, result]));
        onResult(last.map(target => (!target.unreadable ? seen.get(target.key) : undefined) ?? { target, approvals: undefined, rules: undefined, disposition: undefined }), launch);
      } finally { busy = false; }
    },
    async open(notice: ScopedNotice) {
      const before = await targets();
      const target = before?.find(candidate => !candidate.unreadable && candidate.key === notice.target.key);
      if (!target) return;
      const confirmed = await readNoticeTarget(launch, read, target);
      let route: string;
      if (notice.kind === 'rule') {
        if (!confirmed.rules?.current.some(x => x.eventKey === notice.rule.eventKey && x.activationId === notice.rule.activationId)) return;
        route = notice.rule.activationId === 'workspace'
          ? '#/activation'
          : '#/activation?activationId=' + encodeURIComponent(notice.rule.activationId);
      } else if (notice.kind === 'disposition') {
        if (!confirmed.disposition?.some(x => x.subject === notice.disposition.subject && x.disposition === 'requires_owner')) return;
        route = '#/workbench?disposition=' + encodeURIComponent(notice.disposition.subject);
      } else {
        if (!confirmed.approvals?.pendingCount || (!notice.countOnly && !notice.ids.some(id => confirmed.approvals?.approvalIds.includes(id)))) return;
        const [id] = notice.ids;
        route = !notice.countOnly && notice.ids.length === 1 ? '#/review/' + encodeURIComponent((target.ref ? target.ref + '.' : '') + 'a:' + id) : '#/focus';
      }
      const after = await targets();
      return active() && after?.some(candidate => !candidate.unreadable && candidate.key === target.key) ? noticeAddress(launch, target, route) : undefined;
    },
  };
}
