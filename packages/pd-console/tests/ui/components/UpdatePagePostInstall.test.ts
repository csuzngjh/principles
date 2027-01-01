// @vitest-environment jsdom
/**
 * PRI-1376: when a full update completes, the page tells the Owner — per host —
 * exactly which manual step keeps data collection working. The guidance is the
 * installer's own journal entry (confirmed transition), not a page invention:
 * an older journal carries no guidance and the panel is simply absent.
 *
 * Harness mirrors UpdatePageProgress.test.ts: the REAL page with only the API
 * module, page reload and i18n stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UpdatePage } from '../../../src/ui/pages/settings/UpdatePage.js';
import { reloadPage } from '../../../src/ui/utils/page-reload.js';

const { tStub, i18nStub, api, toasts } = vi.hoisted(() => {
  const translations: Record<string, string> = {
    'common.loading': 'Loading…',
    'common.cancel': 'Cancel',
    'pages.update.title': 'Updates',
    'pages.update.currentVersion': 'Current Version',
    'pages.update.latestVersion': 'Latest Version',
    'pages.update.upToDate': 'Up to date',
    'pages.update.updateAvailable': 'Update available',
    'pages.update.checkForUpdates': 'Check for Updates',
    'pages.update.checking': 'Checking…',
    'pages.update.checkFailed': 'Update check failed. Please try again later.',
    'pages.update.history': 'Update History',
    'pages.update.applyUpdate': 'Update Now',
    'pages.update.applyFullUpdate': 'Full Update',
    'pages.update.inProgressToast': 'The update is running in the background.',
    'pages.update.inProgressConfirmed': 'Update finished ({{version}}). Restart the console to load the new version.',
    'pages.update.fullUpdateRestartPrompt': 'The update finished, but the console is still running the previous version. Restart it.',
    'pages.update.fullUpdateSuccess': 'Full update completed.',
    'pages.update.backgroundNote': 'The update runs in the background. You can leave this page.',
    'pages.update.backgroundNoteRestart': 'The update runs in the background. The console needs a restart afterwards.',
    'pages.update.postInstall.title': 'What to do next',
    'pages.update.postInstall.host.codex': 'Codex: open Codex Desktop → Settings → Hooks → Principles Disciple and turn all 5 switches on (trust).',
    'pages.update.postInstall.host.workbuddy': 'WorkBuddy: start a new session, or run /reload-plugins.',
    'pages.update.postInstall.host.openclaw': 'OpenClaw: nothing to do — the installer restarted the gateway automatically.',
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

const PREDECESSOR = 111;
const FINISHED_TEXT = 'Update finished (2.8.11). Restart the console to load the new version.';
const CODEX_INSTRUCTION = 'Codex: open Codex Desktop → Settings → Hooks → Principles Disciple and turn all 5 switches on (trust).';
const OPENCLAW_INSTRUCTION = 'OpenClaw: nothing to do — the installer restarted the gateway automatically.';

const GUIDANCE = {
  hosts: [
    { hostId: 'codex', state: 'installed', restartRequired: true, restartHint: 'trust via /hooks', verifyCommand: 'pd health --host codex --json' },
    { hostId: 'openclaw', state: 'installed', restartRequired: false, restartHint: 'nothing to do' },
  ],
  mcpProbeCommand: 'pd mcp probe --json',
  cliCommand: 'pd',
};

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  });
}

async function passPolls(): Promise<void> {
  await settle();
  act(() => { vi.advanceTimersByTime(3_000); });
  await settle();
}

/** Mounts the page, starts an update, and lets the transaction confirm by hand. */
async function startUpdate(transactionData: Record<string, unknown>): Promise<void> {
  api.fetchUpdateStatus.mockResolvedValue({
    success: true,
    data: { currentVersion: '2.8.10', latestVersion: '2.8.11', hasUpdate: true, state: 'update_available' },
  });
  api.fetchUpdateHistory.mockResolvedValue({ success: true, data: [] });
  api.fetchUpdateRecovery.mockResolvedValue({ success: true, data: { needsRecovery: false, unfinished: [], superseded: [], broken: [], recoveryRequired: [] } });
  api.applyFullUpdate.mockResolvedValue({ success: true, data: { state: 'update_in_progress', transactionId: 'update-1' } });
  api.fetchUpdateTransaction.mockImplementation(async () => ({ success: true, data: transactionData }));
  render(createElement(UpdatePage));
  fireEvent.click(await screen.findByText('Update Now'));
  await settle();
  fireEvent.click(screen.getByText('Full Update'));
  await settle();
  await passPolls();
}

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  for (const mock of Object.values(toasts)) mock.mockReset();
  vi.mocked(reloadPage).mockReset();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('UpdatePage — the post-update per-host guidance panel (PRI-1376)', () => {
  it('a confirmed update with journaled guidance shows what to do, per host', async () => {
    await startUpdate({
      transactionId: 'update-1', exists: true, lastState: 'confirmed', terminal: true,
      productVersion: '2.8.11', serverPid: PREDECESSOR, handover: 'manual',
      postInstall: GUIDANCE,
    });

    expect(await screen.findByText(FINISHED_TEXT)).toBeTruthy();
    const panel = screen.getByTestId('update-post-install-guidance');
    expect(panel.textContent).toContain('What to do next');
    expect(panel.textContent).toContain(CODEX_INSTRUCTION);
    expect(panel.textContent).toContain(OPENCLAW_INSTRUCTION);
    // The installer's English verify commands are for machines, not the panel.
    expect(panel.textContent).not.toContain('pd health --host codex');
  });

  it('an update whose journal carries no guidance renders no panel (never fabricated)', async () => {
    await startUpdate({
      transactionId: 'update-1', exists: true, lastState: 'confirmed', terminal: true,
      productVersion: '2.8.11', serverPid: PREDECESSOR, handover: 'manual',
    });

    expect(await screen.findByText(FINISHED_TEXT)).toBeTruthy();
    expect(screen.queryByTestId('update-post-install-guidance')).toBeNull();
  });

  it('a failed update never shows the guidance panel', async () => {
    api.fetchUpdateStatus.mockResolvedValue({
      success: true,
      data: { currentVersion: '2.8.10', latestVersion: '2.8.11', hasUpdate: true, state: 'update_available' },
    });
    api.fetchUpdateHistory.mockResolvedValue({ success: true, data: [] });
    api.fetchUpdateRecovery.mockResolvedValue({ success: true, data: { needsRecovery: false, unfinished: [], superseded: [], broken: [], recoveryRequired: [] } });
    api.applyFullUpdate.mockResolvedValue({
      success: true,
      data: { state: 'update_in_progress', transactionId: 'update-1' },
    });
    api.fetchUpdateTransaction.mockImplementation(async () => ({
      success: true,
      data: {
        transactionId: 'update-1', exists: true, lastState: 'failed', terminal: true,
        serverPid: PREDECESSOR, handover: 'manual', postInstall: GUIDANCE,
      },
    }));
    render(createElement(UpdatePage));
    fireEvent.click(await screen.findByText('Update Now'));
    await settle();
    fireEvent.click(screen.getByText('Full Update'));
    await settle();
    await passPolls();

    await settle();
    expect(screen.queryByTestId('update-post-install-guidance')).toBeNull();
  });
});
