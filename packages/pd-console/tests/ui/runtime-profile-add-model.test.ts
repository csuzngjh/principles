// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, useState } from 'react';
import { RuntimeProfileManager } from '../../src/ui/pages/control-center/RuntimeProfileManager.js';
import type { ProviderPreset, RedactedRuntimeProfileSummary } from '../../src/ui/api.js';
import i18n from '../../src/ui/i18n/index.js';

const api = vi.hoisted(() => ({
  fetchProviderCatalog: vi.fn(),
  createRuntimeProfile: vi.fn(),
  updateRuntimeProfile: vi.fn(),
  saveProviderCredential: vi.fn(),
  deleteProviderCredential: vi.fn(),
  fetchProviderCredentialStatus: vi.fn(),
  deleteRuntimeProfile: vi.fn(),
  testProviderConnection: vi.fn(),
}));
vi.mock('../../src/ui/api.js', () => api);
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const presetModel = (id: string, api = 'openai-completions', baseUrl = 'https://catalog.example/v1') =>
  ({ id, name: id, api, baseUrl, contextWindow: 8000, maxTokens: 2000, reasoning: false });
const presets: ProviderPreset[] = [
  { id: 'deepseek', api: 'openai-completions', baseUrl: 'https://catalog.example/v1',
    models: [presetModel('chat'), presetModel('reasoner'), presetModel('other-route', 'anthropic-messages', 'https://other.example')] },
  { id: 'anthropic', api: 'anthropic-messages', baseUrl: 'https://anthropic.example',
    models: [presetModel('sonnet', 'anthropic-messages', 'https://anthropic.example')] },
];
const profile = (id: string, fields: Partial<RedactedRuntimeProfileSummary> = {}): RedactedRuntimeProfileSummary => ({
  id, type: 'pi-ai', label: id, provider: 'deepseek', model: 'chat', apiKeyEnv: 'PRIMARY_KEY', readiness: 'ready', ...fields,
});

function renderManager(profiles: RedactedRuntimeProfileSummary[]) {
  // Mimic the owning control center refresh: only after a successful POST can
  // the new profile appear. The real store mutation is covered by config.test.
  const refresh = vi.fn();
  function Harness() {
    const [current, setCurrent] = useState(profiles);
    return createElement(RuntimeProfileManager, {
      profiles: current,
      defaultRuntimeId: profiles[0]?.id ?? '',
      onMutated: () => {
        refresh();
        const [id, fields] = api.createRuntimeProfile.mock.lastCall ?? [];
        if (id && fields) setCurrent((items) => [...items, profile(id, fields)]);
      },
    });
  }
  render(createElement(Harness));
  return refresh;
}

async function open(id: string) {
  const button = await screen.findByRole('button', { name: `Add model using ${id}` });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  await act(async () => { fireEvent.click(button); });
}
function enterModel(value: string) {
  fireEvent.change(screen.getByLabelText('Model'), { target: { value } });
}
async function save() {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add model', exact: true })));
}
function manual() {
  fireEvent.click(screen.getByRole('checkbox', { name: /model/i }));
}
function noUnrelatedWrites() {
  expect(api.updateRuntimeProfile).not.toHaveBeenCalled();
  expect(api.saveProviderCredential).not.toHaveBeenCalled();
  expect(api.deleteProviderCredential).not.toHaveBeenCalled();
  expect(api.fetchProviderCredentialStatus).not.toHaveBeenCalled();
  expect(api.deleteRuntimeProfile).not.toHaveBeenCalled();
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.clearAllMocks();
  api.fetchProviderCatalog.mockResolvedValue({ success: true, data: { providers: presets } });
  api.createRuntimeProfile.mockResolvedValue({ success: true });
  api.testProviderConnection.mockResolvedValue({ success: true, data: { kind: 'ok', latencyMs: 7, message: 'Simulated connection' } });
});
afterEach(cleanup);

describe('Add model from the selected existing connection', () => {
  it('reuses the selected override and credential with a unique profile, never a PATCH or credential mutation', async () => {
    const initial = [profile('deepseek', { baseUrl: 'https://primary.example/v1' }),
      profile('deepseek-2', { baseUrl: 'https://secondary.example/v1', apiKeyEnv: 'SECONDARY_KEY' })];
    const refresh = renderManager(initial);
    await open('deepseek-2');
    expect(screen.getByText('https://secondary.example/v1')).toBeTruthy();
    expect(screen.getByText('SECONDARY_KEY')).toBeTruthy();
    expect(screen.queryByLabelText('API Key')).toBeNull();
    manual();
    enterModel('vendor/new-model');
    await save();
    expect(api.createRuntimeProfile).toHaveBeenCalledTimes(1);
    expect(api.createRuntimeProfile).toHaveBeenCalledWith('deepseek-3', {
      type: 'pi-ai', provider: 'deepseek', model: 'vendor/new-model', apiKeyEnv: 'SECONDARY_KEY', baseUrl: 'https://secondary.example/v1',
    });
    expect(api.testProviderConnection).not.toHaveBeenCalled();
    noUnrelatedWrites();
    expect(refresh).toHaveBeenCalledOnce();
    expect(await screen.findByText('vendor/new-model')).toBeTruthy();
    expect(screen.getByText('default').closest('button')?.textContent).toContain('chat');
    await save(); // save is disabled after the one successful create
    expect(api.createRuntimeProfile).toHaveBeenCalledTimes(1);
  });

  it('adds a catalog model without inventing an override, and refuses a model on a different API', async () => {
    renderManager([profile('deepseek')]);
    await open('deepseek');
    expect(screen.queryByRole('option', { name: /other-route/ })).toBeNull();
    manual();
    enterModel('other-route');
    await save();
    expect(screen.getByRole('alert').textContent).toContain('different endpoint or API format');
    expect(api.createRuntimeProfile).not.toHaveBeenCalled();
    manual();
    enterModel('reasoner');
    await save();
    expect(api.createRuntimeProfile).toHaveBeenCalledWith('deepseek-2', {
      type: 'pi-ai', provider: 'deepseek', model: 'reasoner', apiKeyEnv: 'PRIMARY_KEY',
    });
    noUnrelatedWrites();
  });

  it('manually enters a name using the actual OpenAI-compatible catalog endpoint', async () => {
    renderManager([profile('deepseek')]);
    await open('deepseek');
    manual();
    enterModel('new-id');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Test connection' })));
    expect(api.testProviderConnection).toHaveBeenCalledWith({
      provider: 'deepseek', model: 'new-id', apiKeyEnv: 'PRIMARY_KEY', baseUrl: 'https://catalog.example/v1',
    });
    expect(api.createRuntimeProfile).not.toHaveBeenCalled();
    expect(await screen.findByText('Simulated connection')).toBeTruthy();
    await save();
    expect(api.createRuntimeProfile).toHaveBeenCalledWith('deepseek-2', {
      type: 'pi-ai', provider: 'deepseek', model: 'new-id', apiKeyEnv: 'PRIMARY_KEY', baseUrl: 'https://catalog.example/v1',
    });
    noUnrelatedWrites();
  });

  it('supports custom endpoints with no catalog and refuses an exact duplicate', async () => {
    renderManager([profile('strata', { provider: 'strata', model: 'old', apiKeyEnv: 'STRATA_KEY', baseUrl: 'https://strata.example/v1' })]);
    await open('strata');
    enterModel('old');
    await save();
    expect(screen.getByRole('alert').textContent).toContain('already exists');
    expect(api.createRuntimeProfile).not.toHaveBeenCalled();
    enterModel('new');
    await save();
    expect(api.createRuntimeProfile).toHaveBeenCalledWith('strata-2', {
      type: 'pi-ai', provider: 'strata', model: 'new', apiKeyEnv: 'STRATA_KEY', baseUrl: 'https://strata.example/v1',
    });
    noUnrelatedWrites();
  });

  it('does not change the protocol of an Anthropic connection for an unknown manually entered model', async () => {
    renderManager([profile('anthropic', { provider: 'anthropic', model: 'sonnet', apiKeyEnv: 'ANTHROPIC_KEY' })]);
    await open('anthropic');
    manual();
    enterModel('unknown-model');
    await save();
    expect(screen.getByRole('alert').textContent).toContain('catalog-listed');
    expect(api.createRuntimeProfile).not.toHaveBeenCalled();
    noUnrelatedWrites();
  });

  it('keeps different connections separate and surfaces a refused POST without claiming success', async () => {
    const refresh = renderManager([profile('deepseek', { baseUrl: 'https://primary.example/v1' }),
      profile('deepseek-2', { baseUrl: 'https://secondary.example/v1', apiKeyEnv: 'SECONDARY_KEY', model: 'reasoner' })]);
    await open('deepseek');
    enterModel('reasoner');
    api.createRuntimeProfile.mockResolvedValueOnce({ success: false, error: 'Write refused' });
    await save();
    expect(screen.getByRole('alert').textContent).toBe('Write refused');
    expect(refresh).not.toHaveBeenCalled();
    expect(api.createRuntimeProfile).toHaveBeenCalledWith('deepseek-3', {
      type: 'pi-ai', provider: 'deepseek', model: 'reasoner', apiKeyEnv: 'PRIMARY_KEY', baseUrl: 'https://primary.example/v1',
    });
    noUnrelatedWrites();
  });

  it('asks the user to fix the original connection if its endpoint or credential reference is missing', async () => {
    renderManager([profile('strata', { provider: 'strata', model: 'old', apiKeyEnv: undefined })]);
    await open('strata');
    expect(screen.getByRole('alert').textContent).toContain('original configuration');
    expect(screen.queryByLabelText('Model')).toBeNull();
    expect(api.createRuntimeProfile).not.toHaveBeenCalled();
    noUnrelatedWrites();
  });
});
