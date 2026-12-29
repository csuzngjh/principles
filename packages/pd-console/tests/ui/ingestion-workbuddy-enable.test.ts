// @vitest-environment jsdom
/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.2 / M1 — 「开启实时识别」on
 * the WorkBuddy card of 采集健康. The REAL page, the REAL English dictionary
 * and the REAL client-side validator, a stubbed wire: the offer appears
 * exactly when 对话记录已开启、实时纠正识别已关闭; one click writes the flag of
 * THIS workspace and refreshes the health; a refusal shows its reason instead
 * of a silent nothing (rc-9); and two clicks of one instant are one command
 * (§9.1).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { applyConsoleCatalog, resetConsoleTargetState, selectConsoleTarget, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';
import { parseConsoleCatalog, type ConsoleTarget } from '../../src/ui/utils/console-target.js';
import { IngestionStatusPage } from '../../src/ui/pages/ingestion-status/IngestionStatusPage.js';

const holder = vi.hoisted(() => ({ snapshot: null as unknown }));

vi.mock('../../src/ui/api.js', async () => {
  const { validateIngestionHealth } = await import('../../src/ui/utils/validators.js');
  return {
    fetchIngestionHealth: vi.fn(async () => {
      const data = validateIngestionHealth(holder.snapshot);
      if (data === null) throw new Error('fixture does not pass the client validator');
      return { success: true, data };
    }),
    patchFeatureFlag: vi.fn(),
    fetchIngestionFlowStatus: vi.fn(async () => ({ success: false, error: 'not exercised' })),
    patchPainPerceptionFlag: vi.fn(async () => ({ success: false, error: 'not exercised' })),
    grantPainPerceptionConsent: vi.fn(async () => ({ success: false, error: 'not exercised' })),
    revokePainPerceptionConsent: vi.fn(async () => ({ success: false, error: 'not exercised' })),
  };
});
vi.mock('../../src/ui/pages/ingestion-status/PrincipleUsagePanel.js', () => ({ PrincipleUsagePanel: () => null }));
vi.mock('../../src/ui/pages/ingestion-status/PainFlowStatusPanel.js', () => ({ PainFlowStatusPanel: () => null }));
// Resolve the REAL English dictionary so the test proves the copy exists.
vi.mock('react-i18next', async () => {
  const en = (await import('../../src/ui/i18n/en.json')).default as Record<string, unknown>;
  const resolve = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), en);
  return {
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string } & Record<string, unknown>) => {
        const value = resolve(key);
        const text = typeof value === 'string' ? value : (options?.defaultValue ?? key);
        return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
      },
      i18n: { language: 'en' },
    }),
  };
});

/** A minimal monitored host row whose flags the caller picks. */
const monitoredRow = (ingestionState: 'ENABLED' | 'DISABLED', hostState: 'ENABLED' | 'DISABLED', recognitionState?: 'ENABLED' | 'DISABLED' | 'UNKNOWN') => ({
  status: 'monitored',
  hostFlag: { state: hostState, source: 'config.yaml' },
  ingestionFlag: { state: ingestionState, source: 'config.yaml' },
  ...(recognitionState !== undefined ? { liveKeywordFlag: { state: recognitionState, source: 'user_config' } } : {}),
  consent: { state: 'granted' },
  checkpoints: {
    total: 0, lastSuccessAt: '2026-12-29T08:00:00.000Z', checkpointOffset: 0, lagBytes: 0,
    lagUndetectable: false, incompleteTailCount: 0, lastDegradation: null, sessions: [], truncated: false,
  },
  liveOnly: { sessions: [], truncated: false },
});

const snapshotWith = (workbuddy: ReturnType<typeof monitoredRow>): unknown => ({
  status: 'ok',
  snapshot: {
    generatedAt: '2026-12-29T08:00:00.000Z',
    workspace: '/synthetic/workspace',
    ingestion: { codex: monitoredRow('ENABLED', 'ENABLED'), workbuddy, openclaw: { status: 'not_wired', reason: 'p3', nextAction: 'na' } },
  },
});

import { fetchIngestionHealth, patchFeatureFlag } from '../../src/ui/api.js';

const mountPage = async (): Promise<void> => {
  await act(async () => {
    render(createElement(MemoryRouter, null, createElement(IngestionStatusPage)));
  });
  await screen.findByText('WorkBuddy');
};

function selectFixtureWorkspace(): { alpha: ConsoleTarget; beta: ConsoleTarget } {
  const target = (letter: string): ConsoleTarget => ({
    workspaceRef: `ws_${letter.repeat(24)}`, bindingRevision: `bind_${letter}-1`,
    hostKinds: ['workbuddy'], name: letter, discoveryVerdict: 'authorized',
    readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  });
  const alpha = target('a');
  const beta = target('b');
  const catalog = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: '2026-12-29T08:00:00.000Z',
    bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/health/ingestion', '/api/config'], allScopeReads: [],
    targets: [alpha, beta],
  });
  if (catalog === null) throw new Error('fixture catalog does not parse');
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(catalog);
  selectConsoleTarget(alpha);
  return { alpha, beta };
}

afterEach(() => {
  cleanup();
  resetConsoleTargetState();
});

describe('采集健康 — WorkBuddy「开启实时识别」(§3.2 / M1)', () => {
  it('appears exactly when conversation ingestion is on and recognition is off; one click writes the flag and refreshes the health', async () => {
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'DISABLED'));
    vi.mocked(fetchIngestionHealth).mockClear();
    vi.mocked(patchFeatureFlag).mockResolvedValue({ success: true, data: { feature: 'workbuddy_live_keyword_pain', enabled: true } });
    await mountPage();
    const button = screen.getByTestId('ingestion-workbuddy-enable-live');
    expect(button.textContent).toContain('Turn on live recognition');
    expect(screen.queryByTestId('ingestion-workbuddy-enable-error')).toBeNull();
    const callsBefore = vi.mocked(fetchIngestionHealth).mock.calls.length;
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => { expect(vi.mocked(fetchIngestionHealth).mock.calls.length).toBeGreaterThan(callsBefore); });
    expect(patchFeatureFlag).toHaveBeenCalledWith('workbuddy_live_keyword_pain', true);
  });

  it('is absent when recognition is already on, and when the host integration is off', async () => {
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'ENABLED'));
    await mountPage();
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();

    cleanup();
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'DISABLED', 'DISABLED'));
    await mountPage();
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();
  });

  it.each([
    monitoredRow('DISABLED', 'ENABLED', 'DISABLED'),
    monitoredRow('DISABLED', 'ENABLED', 'ENABLED'),
    monitoredRow('ENABLED', 'ENABLED', 'UNKNOWN'),
    monitoredRow('ENABLED', 'ENABLED'),
    { ...monitoredRow('ENABLED', 'ENABLED', 'DISABLED'), consent: { state: 'flag_on_without_grant' } },
  ])('does not offer a write when recording is off or recognition is unknown/missing', async (row) => {
    holder.snapshot = snapshotWith(row);
    await mountPage();
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();
  });

  it('refreshes the mounted page when a different workspace is selected, not displaying the old recognition offer', async () => {
    const { alpha, beta } = selectFixtureWorkspace();
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'DISABLED'));
    vi.mocked(fetchIngestionHealth).mockClear();
    vi.mocked(patchFeatureFlag).mockClear();
    await mountPage();
    expect(screen.getByTestId('ingestion-workbuddy-enable-live')).toBeTruthy();

    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'ENABLED'));
    await act(async () => { selectConsoleTarget(beta); });
    await waitFor(() => expect(vi.mocked(fetchIngestionHealth)).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();

    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'DISABLED'));
    await act(async () => { selectConsoleTarget(alpha); });
    await waitFor(() => expect(vi.mocked(fetchIngestionHealth)).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('ingestion-workbuddy-enable-live')).toBeTruthy();
    // A refreshed binding for the same workspace also invalidates the old UI.
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'ENABLED'));
    const revised = { ...alpha, bindingRevision: 'bind_a-2' };
    const catalog = parseConsoleCatalog({
      aggregationProtocolVersion: 1, status: 'ready', sampledAt: '2026-12-29T08:01:00.000Z',
      bindingRevision: 'bind_catalog-2', degradedReason: null, nextAction: null,
      dispatchablePrefixes: ['/api/health/ingestion', '/api/config'], allScopeReads: [],
      targets: [revised, beta],
    });
    if (catalog === null) throw new Error('fixture catalog does not parse');
    await act(async () => { applyConsoleCatalog(catalog); });
    await waitFor(() => expect(fetchIngestionHealth).toHaveBeenCalledTimes(4));
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();
    expect(patchFeatureFlag).not.toHaveBeenCalled();
  });

  it('a completed recognition action in the previous workspace cannot refresh the current workspace', async () => {
    const { beta } = selectFixtureWorkspace();
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'DISABLED'));
    vi.mocked(fetchIngestionHealth).mockClear();
    vi.mocked(patchFeatureFlag).mockClear();
    let finish: (value: Awaited<ReturnType<typeof patchFeatureFlag>>) => void = () => undefined;
    vi.mocked(patchFeatureFlag).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await mountPage();
    await act(async () => { fireEvent.click(screen.getByTestId('ingestion-workbuddy-enable-live')); });
    expect(patchFeatureFlag).toHaveBeenCalledTimes(1);

    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'ENABLED'));
    await act(async () => { selectConsoleTarget(beta); });
    await waitFor(() => expect(fetchIngestionHealth).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();

    await act(async () => { finish({ success: true, data: { feature: 'workbuddy_live_keyword_pain', enabled: true } }); });
    expect(fetchIngestionHealth).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();
    expect(patchFeatureFlag).toHaveBeenCalledTimes(1);
  });

  it('a refusal shows its reason — never a silent nothing (rc-9)', async () => {
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'DISABLED'));
    vi.mocked(fetchIngestionHealth).mockClear();
    vi.mocked(patchFeatureFlag).mockResolvedValue({ success: false, error: 'workbuddy_host_disabled', nextAction: 'Enable the WorkBuddy host integration (host.workbuddy) first, then turn on live keyword recognition.' });
    await mountPage();
    await act(async () => { fireEvent.click(screen.getByTestId('ingestion-workbuddy-enable-live')); });
    const error = await screen.findByTestId('ingestion-workbuddy-enable-error');
    expect(error.textContent).toContain('Enable the WorkBuddy host integration');
    // No refresh happened — the state did not change.
    expect(vi.mocked(fetchIngestionHealth)).toHaveBeenCalledTimes(1);
  });

  it('two clicks of one instant are one command (§9.1)', async () => {
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED', 'DISABLED'));
    let release: (value: { success: boolean; data?: unknown }) => void = () => undefined;
    vi.mocked(patchFeatureFlag).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await mountPage();
    const button = screen.getByTestId('ingestion-workbuddy-enable-live');
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(patchFeatureFlag).toHaveBeenCalledTimes(1);
    await act(async () => { release({ success: true, data: { feature: 'workbuddy_live_keyword_pain', enabled: true } }); });
  });
});
