// @vitest-environment jsdom
/**
 * SPEC §7.1 — the per-host expandable chain panel on 采集健康. The REAL
 * component, the REAL English dictionary and the REAL client validator, a
 * stubbed wire: lazy fetch on first expand only; the 16 stages render in SPEC
 * order with the SPEC tuple; the FIRST breakpoint is marked; a read failure
 * shows its own error line (rc-9).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { HostChainPanel } from '../../src/ui/pages/ingestion-status/HostChainPanel.js';
import { parseHostChainView } from '../../src/ui/api-host-chain.js';
import { HOST_CHAIN_HOSTS, HOST_CHAIN_STAGE_IDS } from '../../src/shared/host-chain-contract.js';

const holder = vi.hoisted(() => ({ snapshot: null as unknown, reject: false }));

vi.mock('../../src/ui/api-host-chain.js', async () => {
  const real = await import('../../src/ui/api-host-chain.js');
  return {
    ...real,
    fetchHostChain: vi.fn(async () => {
      if (holder.reject) return { success: false as const, error: 'host_chain_error' };
      const data = real.parseHostChainView(holder.snapshot);
      if (data === null) throw new Error('fixture does not pass the client validator');
      return { success: true as const, data };
    }),
  };
});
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

/** A valid view: every host 16 stages; codex carries one breakpoint at plugin. */
function snapshotWithBreakpoint(): unknown {
  const chains: Record<string, unknown> = {};
  for (const host of HOST_CHAIN_HOSTS) {
    const stages = HOST_CHAIN_STAGE_IDS.map((id) => ({
      id,
      state: 'observed',
      lastSuccessAt: null,
      evidenceRef: `${id}:0`,
      scope: 'host',
      blocking: false,
    }));
    if (host === 'codex') {
      stages[1] = { id: 'plugin', state: 'observed', lastSuccessAt: null, evidenceRef: 'hostFlag:config.yaml', reasonCode: 'host_flag_disabled', nextActionCode: 'enable_host_integration', scope: 'host', blocking: true };
    }
    chains[host] = { hostKind: host, stages, firstBreakpoint: host === 'codex' ? 1 : null };
  }
  return { schemaVersion: 'pd.hostChain.v1', generatedAt: '2026-12-29T12:00:00.000Z', chains };
}

afterEach(cleanup);

async function openCodex(): Promise<void> {
  await act(async () => {
    render(createElement(HostChainPanel, { host: 'codex' as never }));
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId('host-chain-codex-summary'));
  });
  await screen.findByTestId('host-chain-stage-binding');
}

describe('采集健康 — HostChainPanel (§7.1)', () => {
  it('renders all 16 stages in SPEC order with the tuple; the FIRST breakpoint is marked', async () => {
    holder.reject = false;
    holder.snapshot = snapshotWithBreakpoint();
    await openCodex();
    const rows = screen.getByTestId('host-chain-codex').querySelectorAll('li');
    expect(rows).toHaveLength(16);
    expect(rows[0]?.getAttribute('data-testid')).toBe('host-chain-stage-binding');
    expect(rows[15]?.getAttribute('data-testid')).toBe('host-chain-stage-independent_behavior');
    // Only the plugin row is the breakpoint — the copy comes from the real dictionary.
    const breakpoint = screen.getByTestId('host-chain-stage-plugin');
    expect(breakpoint.getAttribute('data-first-breakpoint')).toBe('true');
    expect(breakpoint.textContent).toContain('Host integration');
    expect(breakpoint.textContent).toContain('hostFlag:config.yaml');
    expect(screen.getByTestId('host-chain-stage-binding').getAttribute('data-first-breakpoint')).toBeNull();
  });

  it('fetches lazily — nothing on the wire until the panel is expanded', async () => {
    holder.reject = false;
    holder.snapshot = snapshotWithBreakpoint();
    const { fetchHostChain } = await import('../../src/ui/api-host-chain.js');
    vi.mocked(fetchHostChain).mockClear();
    await act(async () => {
      render(createElement(HostChainPanel, { host: 'workbuddy' as never }));
    });
    expect(vi.mocked(fetchHostChain)).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('host-chain-workbuddy-summary'));
    });
    await screen.findByTestId('host-chain-stage-binding');
    expect(vi.mocked(fetchHostChain)).toHaveBeenCalledTimes(1);
  });

  it('a read failure shows its own error line, retries on reopen and caches success (rc-9)', async () => {
    holder.reject = true;
    holder.snapshot = snapshotWithBreakpoint();
    const { fetchHostChain } = await import('../../src/ui/api-host-chain.js');
    vi.mocked(fetchHostChain).mockClear();
    await act(async () => {
      render(createElement(HostChainPanel, { host: 'openclaw' as never }));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('host-chain-openclaw-summary'));
    });
    expect(await screen.findByTestId('host-chain-openclaw-error')).toBeDefined();
    expect(vi.mocked(fetchHostChain)).toHaveBeenCalledTimes(1);
    holder.reject = false;
    const summary = screen.getByTestId('host-chain-openclaw-summary');
    await act(async () => { fireEvent.click(summary); });
    await act(async () => { fireEvent.click(summary); });
    await screen.findByTestId('host-chain-stage-binding');
    expect(screen.queryByTestId('host-chain-openclaw-error')).toBeNull();
    expect(vi.mocked(fetchHostChain)).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(summary); });
    await act(async () => { fireEvent.click(summary); });
    expect(vi.mocked(fetchHostChain)).toHaveBeenCalledTimes(2);
  });
});

describe('parseHostChainView — the strict client gate', () => {
  it('accepts the fixture through the REAL validator', () => {
    expect(parseHostChainView(snapshotWithBreakpoint())).not.toBeNull();
  });
  it('rejects a chain with a missing stage, a wrong order and a wrong schemaVersion', () => {
    const good = snapshotWithBreakpoint() as { chains: Record<string, { stages: unknown[] }> };
    const missing = structuredClone(good);
    missing.chains.codex!.stages.splice(5, 1);
    expect(parseHostChainView(missing)).toBeNull();
    const swapped = structuredClone(good);
    const stages = swapped.chains.codex!.stages;
    const a = stages[3] as { id: string };
    const b = stages[4] as { id: string };
    a.id = b.id;
    b.id = 'user_messages';
    expect(parseHostChainView(swapped)).toBeNull();
    const wrongSchema = structuredClone(good) as { schemaVersion: string };
    wrongSchema.schemaVersion = 'pd.hostChain.v0';
    expect(parseHostChainView(wrongSchema)).toBeNull();
  });
});
