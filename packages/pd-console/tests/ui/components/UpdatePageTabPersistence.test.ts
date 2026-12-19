// @vitest-environment jsdom
/**
 * UpdatePage + UpdateProvider: progress survives tab/route switches and page reloads.
 *
 * Pins the exact user-reported bug:
 * 1. Starting an update, navigating away from `/update` (unmounting `UpdatePage`),
 *    and navigating back keeps the progress panel and live polling intact.
 * 2. Mounting `UpdatePage` while the server reports an active transaction in
 *    `/api/update/recovery` automatically reattaches to the progress panel
 *    instead of showing a recovery alarm banner.
 * 3. After an auto-handover reload, the completion banner confirms the new version.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UpdateProvider } from '../../../src/ui/contexts/UpdateContext.js';
import { UpdatePage } from '../../../src/ui/pages/settings/UpdatePage.js';

const { tStub, i18nStub, api, toasts } = vi.hoisted(() => {
  const translations: Record<string, string> = {
    'common.loading': 'Loading…',
    'common.cancel': 'Cancel',
    'common.technicalDetails': 'Technical details',
    'pages.update.title': 'Updates',
    'pages.update.currentVersion': 'Current Version',
    'pages.update.latestVersion': 'Latest Version',
    'pages.update.upToDate': 'Up to date',
    'pages.update.updateAvailable': 'Update available',
    'pages.update.checkForUpdates': 'Check for Updates',
    'pages.update.checking': 'Checking…',
    'pages.update.checkFailed': 'Update check failed.',
    'pages.update.history': 'Update History',
    'pages.update.applyUpdate': 'Update Now',
    'pages.update.applyFullUpdate': 'Full Update',
    'pages.update.inProgressToast': 'Update started.',
    'pages.update.inProgressPanel': 'Update in progress',
    'pages.update.progressPending': 'Getting the progress…',
    'pages.update.elapsed': 'elapsed {{time}}',
    'pages.update.backgroundNote': 'The update runs in the background.',
    'pages.update.stage.download': 'Download',
    'pages.update.stage.verify': 'Verify',
    'pages.update.stage.deploy': 'Deploy',
    'pages.update.stage.finalize': 'Finish',
    'pages.update.stageTitle.download': 'Downloading the release',
    'pages.update.stageTitle.verify': 'Verifying the release',
    'pages.update.stageTitle.deploy': 'Deploying the new version',
    'pages.update.stageTitle.finalize': 'Verifying and finishing',
    'pages.update.stageHint.download': 'This depends on your network.',
    'pages.update.stageHint.verify': 'Unpacking the release.',
    'pages.update.stageHint.deploy': 'Replacing the PD components.',
    'pages.update.stageHint.finalize': 'Starting the new version.',
    'pages.update.downloadReceived': '{{received}} / {{total}}',
    'pages.update.downloadRate': '{{rate}}/s',
    'pages.update.downloadRemaining': 'about {{time}} left',
    'pages.update.stepLabel': 'Installer step',
    'pages.update.recoveryBanner': 'An unfinished update transaction was found',
    'pages.update.recoveryItem': 'Transaction {{id}} stopped at phase "{{phase}}"',
    'pages.update.updatedBanner': 'Successfully updated to {{version}}.',
    'pages.update.dismiss': 'Dismiss',
  };
  const t = (key: string, args?: Record<string, unknown>): string => {
    let text = translations[key] ?? key;
    for (const [name, value] of Object.entries(args ?? {})) {
      text = text.replace(`{{${name}}}`, String(value));
    }
    return text;
  };
  return {
    tStub: t,
    i18nStub: { language: 'en' },
    api: {
      fetchUpdateStatus: vi.fn(),
      fetchUpdateHistory: vi.fn(),
      fetchUpdateRecovery: vi.fn(),
      fetchUpdateTransaction: vi.fn(),
      applyFullUpdate: vi.fn(),
      pruneUpdateHistory: vi.fn(),
    },
    toasts: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  };
});

vi.mock('../../../src/ui/api.js', () => ({
  fetchUpdateStatus: (...args: unknown[]) => api.fetchUpdateStatus(...args),
  fetchUpdateHistory: (...args: unknown[]) => api.fetchUpdateHistory(...args),
  fetchUpdateRecovery: (...args: unknown[]) => api.fetchUpdateRecovery(...args),
  fetchUpdateTransaction: (...args: unknown[]) => api.fetchUpdateTransaction(...args),
  applyFullUpdate: (...args: unknown[]) => api.applyFullUpdate(...args),
  pruneUpdateHistory: (...args: unknown[]) => api.pruneUpdateHistory(...args),
}));
vi.mock('../../../src/ui/utils/page-reload.js', () => ({ reloadPage: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: tStub, i18n: i18nStub }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('sonner', () => ({
  toast: { error: toasts.error, success: toasts.success, info: toasts.info },
}));

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  });
}

function TabHarness() {
  const [tab, setTab] = useState<'update' | 'other'>('update');
  return createElement(
    UpdateProvider,
    null,
    createElement('button', { type: 'button', onClick: () => setTab('other') }, 'Switch Away'),
    createElement('button', { type: 'button', onClick: () => setTab('update') }, 'Switch Back'),
    tab === 'update' ? createElement(UpdatePage) : createElement('div', { 'data-testid': 'other-tab' }, 'Other Page'),
  );
}

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  for (const mock of Object.values(toasts)) mock.mockReset();
  window.sessionStorage.clear();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.useRealTimers();
});

describe('UpdatePage progress persistence across tab switches and reloads', () => {
  it('keeps the update progress panel and live polling intact after switching to another tab and back', async () => {
    const startIso = new Date().toISOString();
    api.fetchUpdateStatus.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.14.0', latestVersion: '2.14.1', hasUpdate: true, state: 'update_available' },
    });
    api.fetchUpdateHistory.mockResolvedValue({ success: true, data: [] });
    api.fetchUpdateRecovery.mockResolvedValue({
      success: true,
      data: { needsRecovery: false, activeTransactions: [], unfinished: [], superseded: [], broken: [], recoveryRequired: [] },
    });
    api.applyFullUpdate.mockResolvedValue({
      success: true,
      data: { state: 'update_in_progress', transactionId: 'update-tab-1', serverPid: 101 },
    });

    let pollCount = 0;
    api.fetchUpdateTransaction.mockImplementation(async () => {
      pollCount += 1;
      if (pollCount === 1) {
        return {
          success: true,
          data: {
            transactionId: 'update-tab-1',
            exists: true,
            lastState: 'planned',
            terminal: false,
            startedAt: startIso,
            lastAt: startIso,
            serverPid: 101,
            handover: 'console',
            progress: { at: startIso, step: 'Downloading…', bytesReceived: 10 * 1024 * 1024, bytesTotal: 100 * 1024 * 1024 },
          },
        };
      }
      return {
        success: true,
        data: {
          transactionId: 'update-tab-1',
          exists: true,
          lastState: 'verified',
          terminal: false,
          startedAt: startIso,
          lastAt: startIso,
          serverPid: 101,
          handover: 'console',
          progress: { at: new Date().toISOString(), step: 'Installing pd-console...', percent: 65 },
        },
      };
    });

    render(createElement(TabHarness));
    fireEvent.click(await screen.findByText('Update Now'));
    await settle();
    fireEvent.click(screen.getByText('Full Update'));
    await settle();

    expect(screen.getByTestId('update-progress-stage').textContent).toBe('Downloading the release');
    expect(screen.getByTestId('update-progress-percent').textContent).toBe('10%');

    // Switch to another tab — UpdatePage unmounts, but UpdateProvider keeps polling.
    fireEvent.click(screen.getByText('Switch Away'));
    await settle();
    expect(screen.getByTestId('other-tab')).toBeTruthy();

    act(() => { vi.advanceTimersByTime(3_000); });
    await settle();

    // Switch back to Updates — progress is still visible with the updated deploy stage.
    fireEvent.click(screen.getByText('Switch Back'));
    await settle();

    expect(screen.getByTestId('update-progress-panel')).toBeTruthy();
    expect(screen.getByTestId('update-progress-stage').textContent).toBe('Deploying the new version');
    expect(screen.getByTestId('update-progress-percent').textContent).toBe('65%');
    expect(screen.queryByText('An unfinished update transaction was found')).toBeNull();
  });

  it('automatically reattaches to an active transaction reported by /api/update/recovery on fresh mount', async () => {
    const startIso = new Date().toISOString();
    api.fetchUpdateStatus.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.14.0', latestVersion: '2.14.1', hasUpdate: true, state: 'update_available' },
    });
    api.fetchUpdateHistory.mockResolvedValue({ success: true, data: [] });
    api.fetchUpdateRecovery.mockResolvedValue({
      success: true,
      data: {
        needsRecovery: false,
        activeTransactions: [{
          transactionId: 'update-reattach-1',
          exists: true,
          lastState: 'planned',
          terminal: false,
          startedAt: startIso,
          lastAt: startIso,
          serverPid: 202,
          handover: 'console',
          progress: { at: startIso, step: 'Downloading…', bytesReceived: 50 * 1024 * 1024, bytesTotal: 100 * 1024 * 1024 },
        }],
        unfinished: [],
        superseded: [],
        broken: [],
        recoveryRequired: [],
      },
    });
    api.fetchUpdateTransaction.mockResolvedValue({
      success: true,
      data: {
        transactionId: 'update-reattach-1',
        exists: true,
        lastState: 'planned',
        terminal: false,
        startedAt: startIso,
        lastAt: startIso,
        serverPid: 202,
        handover: 'console',
        progress: { at: startIso, step: 'Downloading…', bytesReceived: 50 * 1024 * 1024, bytesTotal: 100 * 1024 * 1024 },
      },
    });

    render(createElement(UpdateProvider, null, createElement(UpdatePage)));
    await settle();

    expect(screen.getByTestId('update-progress-panel')).toBeTruthy();
    expect(screen.getByTestId('update-progress-percent').textContent).toBe('50%');
    expect(screen.queryByText('An unfinished update transaction was found')).toBeNull();
  });

  it('shows and dismisses the post-reload completion confirmation banner', async () => {
    window.sessionStorage.setItem('pd-console:updated-version', '2.14.1');
    api.fetchUpdateStatus.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.14.1', latestVersion: '2.14.1', hasUpdate: false, state: 'up_to_date' },
    });
    api.fetchUpdateHistory.mockResolvedValue({ success: true, data: [] });
    api.fetchUpdateRecovery.mockResolvedValue({
      success: true,
      data: { needsRecovery: false, activeTransactions: [], unfinished: [], superseded: [], broken: [], recoveryRequired: [] },
    });

    render(createElement(UpdateProvider, null, createElement(UpdatePage)));
    await settle();

    expect(screen.getByTestId('update-completed-banner').textContent).toContain('Successfully updated to 2.14.1.');
    fireEvent.click(screen.getByText('Dismiss'));
    expect(screen.queryByTestId('update-completed-banner')).toBeNull();
  });
});
