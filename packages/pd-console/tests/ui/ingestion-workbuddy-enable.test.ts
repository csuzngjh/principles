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
const monitoredRow = (ingestionState: 'ENABLED' | 'DISABLED', hostState: 'ENABLED' | 'DISABLED') => ({
  status: 'monitored',
  hostFlag: { state: hostState, source: 'config.yaml' },
  ingestionFlag: { state: ingestionState, source: 'config.yaml' },
  consent: { state: 'granted_v3' },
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

afterEach(cleanup);

describe('采集健康 — WorkBuddy「开启实时识别」(§3.2 / M1)', () => {
  it('appears exactly when conversation ingestion is on and recognition is off; one click writes the flag and refreshes the health', async () => {
    holder.snapshot = snapshotWith(monitoredRow('DISABLED', 'ENABLED'));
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
    holder.snapshot = snapshotWith(monitoredRow('ENABLED', 'ENABLED'));
    await mountPage();
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();

    cleanup();
    holder.snapshot = snapshotWith(monitoredRow('DISABLED', 'DISABLED'));
    await mountPage();
    expect(screen.queryByTestId('ingestion-workbuddy-enable-live')).toBeNull();
  });

  it('a refusal shows its reason — never a silent nothing (rc-9)', async () => {
    holder.snapshot = snapshotWith(monitoredRow('DISABLED', 'ENABLED'));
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
    holder.snapshot = snapshotWith(monitoredRow('DISABLED', 'ENABLED'));
    let release: (value: { success: boolean; data?: unknown }) => void = () => undefined;
    vi.mocked(patchFeatureFlag).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await mountPage();
    const button = screen.getByTestId('ingestion-workbuddy-enable-live');
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(patchFeatureFlag).toHaveBeenCalledTimes(1);
    await act(async () => { release({ success: true, data: { feature: 'workbuddy_live_keyword_pain', enabled: true } }); });
  });
});
