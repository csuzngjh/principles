// @vitest-environment jsdom
/**
 * Rule_Glance on an aggregate instance: the route answers for one workspace
 * at a time, so the glance reads each readable workspace with its target
 * headers and shows one line per workspace. It never sums counts across
 * workspaces, and an unreadable workspace is named as unreadable — never as
 * "no rules". The single-workspace path stays covered by rule-glance.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { impactOf, withCounts } from '../helpers/rule-activity-fixture.js';
import {
  parseConsoleCatalog,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
} from '../../src/ui/utils/console-target.js';
import {
  applyConsoleCatalog,
  resetConsoleTargetState,
  selectConsoleTarget,
  setConsoleScopeMode,
} from '../../src/ui/utils/console-target-store.js';

vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const zh = (await import('../../src/ui/i18n/zh-CN.json')).default;
  const instance = createInstance();
  await instance.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
  const t = instance.t.bind(instance);
  return { useTranslation: () => ({ t, i18n: instance }) };
});

import { RuleGlance } from '../../src/ui/pages/today/RuleGlance.js';

const NOW = '2026-12-21T08:00:00.000Z';
const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;

function target(workspaceRef: string, name: string, hostKinds: string[]): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  };
}
const ALPHA = target(REF_A, 'alpha', ['codex']);
const BETA = target(REF_B, 'beta', ['openclaw', 'workbuddy']);

function installCatalog(targets: ConsoleTarget[]): void {
  setConsoleScopeMode('aggregate');
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog',
    degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/rule-policy'], allScopeReads: [],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  applyConsoleCatalog(parsed);
}

interface RawEntryOptions {
  readonly id: string;
  readonly checked: number;
  readonly counts: ReturnType<typeof withCounts>;
  readonly evaluationPoint?: 'tool_call' | 'turn_end';
  readonly configuredStart?: 'observe' | 'remind' | 'block' | 'pushback';
  readonly restriction?: { reason: string; allowedStarts: string[] } | null;
  readonly hosts?: string[];
}

function rawEntry(options: RawEntryOptions): Record<string, unknown> {
  const evaluationPoint = options.evaluationPoint ?? 'tool_call';
  const configuredStart = options.configuredStart ?? 'remind';
  const restriction = options.restriction ?? null;
  return {
    activationId: `act-${options.id}`,
    ruleId: `rule-${options.id}`,
    ruleLineageId: `lineage-${options.id}`,
    mode: 'live',
    title: `规则 ${options.id}`,
    summary: `摘要 ${options.id}`,
    enforcement: { start: configuredStart, escalateAfterReminders: null, waiverQuota: 0 },
    runningState: { state: 'running' },
    activity: {
      status: 'ok',
      checkedCount: options.checked,
      digest: { counts: options.counts, latestAt: null, moments: [] },
      impact: impactOf({
        counts: options.counts, evaluationPoint, configuredStart, restriction,
        ...(options.hosts === undefined ? {} : { hosts: options.hosts }),
      }),
    },
  };
}

const summary = (entries: unknown[]) => ({
  generatedAt: NOW, windowDays: 7, windowSince: NOW, entries, hosts: [], unavailable: [],
});

const healthySummary = summary([
  rawEntry({ id: 'healthy', checked: 4, counts: withCounts({ followed: 2, reminded: 1, blocked: 1 }) }),
]);
const restrictedCounts = withCounts({ unexecutable: 59, not_triggered: 55, undecidable: 32 });
const restrictedSummary = summary([
  rawEntry({
    id: 'd01', checked: 146, counts: restrictedCounts,
    evaluationPoint: 'turn_end', configuredStart: 'block',
    restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] },
    hosts: ['openclaw'],
  }),
]);

interface Call { path: string; ref: string }

function installFetch(answer: (call: Call) => Record<string, unknown> | { status: number; error: string } | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
    const call = { path: url.pathname, ref: headers[WORKSPACE_REF_HEADER] ?? '' };
    calls.push(call);
    const reply = answer(call) ?? { status: 404, error: 'not_in_fixture' };
    const ok = !('status' in reply);
    return { ok, status: ok ? 200 : reply.status, json: async () => (ok ? reply : { error: reply.error, message: reply.error }) };
  }));
  return calls;
}

beforeEach(() => { resetConsoleTargetState(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetConsoleTargetState(); });

describe('RuleGlance in the aggregate scope', () => {
  it('reads each workspace on its own and renders one glance line per workspace — never a sum', async () => {
    installCatalog([ALPHA, BETA]);
    const calls = installFetch((call) => {
      if (call.path !== '/api/rule-policy/activity') return undefined;
      if (call.ref === REF_A) return { success: true, data: healthySummary };
      if (call.ref === REF_B) return { success: true, data: restrictedSummary };
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(RuleGlance)));
    await waitFor(() => { expect(screen.getAllByTestId('rule-glance-workspace')).toHaveLength(2); });

    expect(calls.map((call) => call.ref).sort()).toEqual([REF_A, REF_B]);
    expect(screen.getAllByTestId('rule-glance-workspace').map((node) => node.getAttribute('data-workspace'))).toEqual(['alpha', 'beta']);

    const sentences = screen.getAllByTestId('rule-glance-sentence').map((node) => node.textContent ?? '');
    expect(sentences).toHaveLength(2);
    expect(sentences.some((line) => line.includes('4 次操作'))).toBe(true);
    expect(sentences.some((line) => line.includes('146 次操作'))).toBe(true);
    // The two workspace counts are never added into a third glance (4 + 146).
    expect(sentences.some((line) => line.includes('150 次操作'))).toBe(false);

    // A restriction in the second workspace is still surfaced with its links.
    expect(screen.getByTestId('rule-glance-restricted').textContent).toContain('1 条规则的执行方式无法按批准的方式生效。');
    expect(screen.getByTestId('rule-glance-review-enforcement').getAttribute('href')).toBe(`/activation?activationId=act-d01&workspaceRef=${encodeURIComponent(REF_B)}`);
    expect(screen.getByTestId('rule-glance-view-verdicts').textContent).toBe('查看这 59 次判断');
    expect(screen.getByTestId('rule-glance-view-verdicts').getAttribute('href')).toBe(`/activation?workspaceRef=${encodeURIComponent(REF_B)}#rule-overview`);
    expect(screen.getByTestId('rule-glance-link').getAttribute('href')).toBe('/activation#rule-overview');
  });

  it('names an unreadable workspace with its reason instead of treating it as having no rules', async () => {
    installCatalog([ALPHA, BETA]);
    installFetch((call) => {
      if (call.path !== '/api/rule-policy/activity') return undefined;
      if (call.ref === REF_A) return { success: true, data: healthySummary };
      if (call.ref === REF_B) return { status: 500, error: 'workspace_rule_down' };
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(RuleGlance)));
    await waitFor(() => { expect(screen.getAllByTestId('rule-glance-workspace')).toHaveLength(2); });

    expect(screen.getAllByTestId('rule-glance-sentence')).toHaveLength(1);
    const unavailable = screen.getByTestId('rule-glance-workspace-unavailable');
    expect(unavailable.textContent).toContain('这个工作区的规则状态暂时读不到：');
    expect(unavailable.textContent).toContain('workspace_rule_down');
    expect(screen.queryByTestId('rule-glance-restricted')).toBeNull();
  });

  it('reads the one viewed workspace in the one-target view', async () => {
    installCatalog([ALPHA, BETA]);
    selectConsoleTarget(ALPHA);
    const calls = installFetch((call) => {
      if (call.path !== '/api/rule-policy/activity') return undefined;
      return call.ref === REF_A ? { success: true, data: healthySummary } : undefined;
    });
    render(createElement(MemoryRouter, null, createElement(RuleGlance)));
    await waitFor(() => { expect(screen.getAllByTestId('rule-glance-workspace')).toHaveLength(1); });

    expect(screen.getByTestId('rule-glance-workspace').getAttribute('data-workspace')).toBe('alpha');
    expect(screen.getByTestId('rule-glance-sentence').textContent).toContain('4 次操作');
    expect(calls).toEqual([{ path: '/api/rule-policy/activity', ref: REF_A }]);
  });
});
