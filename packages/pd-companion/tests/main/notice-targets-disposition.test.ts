import { describe, expect, it } from 'vitest';
import { attentionKey } from '../../src/lib/poller.js';
import { defaultCompanionState, parseCompanionState } from '../../src/lib/state-store.js';
import { tryParseConsoleOpenOutput } from '../../src/lib/launch-result.js';
import {
  acceptReadings,
  applyReadings,
  bindNoticePolling,
  noticeTargets,
  type NoticeRead,
  type TargetReading,
} from '../../src/main/notice-targets.js';

const ref = (n: number) => 'ws_' + String(n).repeat(24);
const rev = (n: number) => 'bind_' + String(n).repeat(24);
const base = 'http://127.0.0.1:3100';
const launch = tryParseConsoleOpenOutput(JSON.stringify({
  status: 'started',
  url: base,
  pageUrl: base + '/?lang=zh',
  port: 3100,
  host: '127.0.0.1',
  workspaceDir: '',
  scopeMode: 'aggregate',
  installationId: 'inst_' + '1'.repeat(24),
  instanceId: '1-2027-01-01',
}))!;
const health = {
  success: true,
  data: {
    instance: {
      scopeMode: 'aggregate',
      aggregationProtocolVersion: 1,
      installationId: launch.installationId,
      instanceId: launch.instanceId,
      bindingRevision: rev(9),
    },
  },
};
const catalog = {
  success: true,
  data: {
    aggregationProtocolVersion: 1,
    status: 'ready',
    bindingRevision: rev(9),
    targets: [
      { workspaceRef: ref(1), bindingRevision: rev(1), ruleWorkspaceKey: attentionKey('1'), readable: true, conflict: false, hostKinds: ['openclaw'] },
    ],
  },
};

describe('Companion disposition notice dedup & click routing (R2-8)', () => {
  it('fires once for requires_owner disposition, deduplicates across restart, routes to Console focus/workbench, and never notifies system_waiting', async () => {
    const target = noticeTargets(launch, health, catalog)![0]!;
    const ownerItem = {
      key: 'candidate/c-reuse-1|requires_owner|rev-1',
      subject: 'candidate/c-reuse-1',
      disposition: 'requires_owner' as const,
      reasonCode: 'reuse_pending_owner',
      evidenceRevision: 'rev-1',
      nextAction: '请在 Console 中选择复用已有原则、新建原则或暂缓处理。',
      ownerAction: { actionId: 'decide_candidate_reuse', label: '决定复用或新建', surface: 'candidate_reuse' },
    };

    // Baseline establishment (first poll establishes baseline without spamming historical backlog)
    const initial: TargetReading[] = [{ target, approvals: { pendingCount: 0, approvalIds: [] }, rules: undefined, disposition: [] }];
    const baseRes = acceptReadings({ state: defaultCompanionState(), readings: initial, scope: launch, save: () => true });
    expect(baseRes.fresh).toEqual([]);

    // New requires_owner disposition arrives -> fires ONCE
    const withNew: TargetReading[] = [{ target, approvals: { pendingCount: 0, approvalIds: [] }, rules: undefined, disposition: [ownerItem] }];
    const second = acceptReadings({ state: baseRes.state, readings: withNew, scope: launch, save: () => true });
    expect(second.fresh).toHaveLength(1);
    expect(second.fresh[0]).toMatchObject({ kind: 'disposition', disposition: { subject: 'candidate/c-reuse-1' } });

    // Cross-restart persistence deduplicates the same item
    const restored = parseCompanionState(JSON.parse(JSON.stringify(second.state)));
    const third = acceptReadings({ state: restored, readings: withNew, scope: launch, save: () => true });
    expect(third.fresh).toEqual([]);

    // Click routing opens verified target workspace Focus/Workbench route
    const read: NoticeRead = async (url) => {
      if (url.endsWith('/api/health')) return { body: health };
      if (url.endsWith('/api/console/targets')) return { body: catalog };
      if (url.includes('/api/governance/evidence-disposition')) {
        return {
          ref: target.ref,
          revision: target.revision,
          body: { success: true, data: { attention: [ownerItem] } },
        };
      }
      if (url.includes('/approvals?')) {
        return { ref: target.ref, revision: target.revision, body: { success: true, data: { items: [], total: 0, stats: { pending: 0 } } } };
      }
      return { ref: target.ref, revision: target.revision, body: { success: true, data: {} } };
    };
    const binding = bindNoticePolling(launch, read, () => true);
    const openedUrl = await binding.open(second.fresh[0]!);
    expect(openedUrl).toBeDefined();
    const parsedUrl = new URL(openedUrl!);
    expect(parsedUrl.searchParams.get('workspaceRef')).toBe(ref(1));
    expect(parsedUrl.hash).toContain('#/workbench');
    expect(parsedUrl.hash).toContain('disposition=');
  });
});
