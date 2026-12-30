// @vitest-environment jsdom
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useAlwaysOnPins } from '../../src/ui/pages/principles/useAlwaysOnPins.js';
import { fetchAlwaysOnPins, setPrincipleAlwaysOnPin } from '../../src/ui/api.js';
import { resetConsoleTargetState, selectConsoleTarget } from '../../src/ui/utils/console-target-store.js';
import type { ConsoleTarget } from '../../src/ui/utils/console-target.js';
vi.mock('../../src/ui/api.js', () => ({ fetchAlwaysOnPins: vi.fn(), setPrincipleAlwaysOnPin: vi.fn() }));
const ok = (ids: string[]) => ({success: true as const, data: {alwaysOnPrincipleIds: ids, softLimit: 8}});
function pick(id: string) {
  selectConsoleTarget({ workspaceRef: id, bindingRevision: '1' } as ConsoleTarget);
}
afterEach(() => { cleanup(); resetConsoleTargetState(); vi.resetAllMocks(); });

describe('workspace-scoped always-on pins', () => {
  it('does not publish a late write from A into B, while both B panels receive B writes', async () => {
    pick('A');
    vi.mocked(fetchAlwaysOnPins).mockResolvedValue(ok([]));
    let deliver!: () => void;
    vi.mocked(setPrincipleAlwaysOnPin).mockImplementationOnce(() => new Promise(resolve => {
      deliver = () => resolve({...ok(['p']), data: {...ok(['p']).data, principleId: 'p', pinned: true, softLimitExceeded: false}});
    }));
    const list = renderHook(() => useAlwaysOnPins(0));
    const detail = renderHook(() => useAlwaysOnPins('p'));
    await waitFor(() => expect(list.result.current.pinReady).toBe(true));
    let pending!: Promise<boolean>;
    act(() => { pending = list.result.current.togglePin('p'); });
    act(() => pick('B'));
    await waitFor(() => expect(detail.result.current.pinReady).toBe(true));
    await act(async () => { deliver(); expect(await pending).toBe(false); });
    expect(list.result.current.pinnedIds.has('p')).toBe(false);
    expect(detail.result.current.pinnedIds.has('p')).toBe(false);
    vi.mocked(setPrincipleAlwaysOnPin).mockResolvedValueOnce({...ok(['p']), data: {...ok(['p']).data, principleId: 'p', pinned: true, softLimitExceeded: false}});
    await act(async () => { await detail.result.current.togglePin('p'); });
    expect(list.result.current.pinnedIds.has('p')).toBe(true);
    expect(detail.result.current.pinnedIds.has('p')).toBe(true);
  });
  it('addresses identical ids in an all-hosts list to the stamped workspace, not the selected default', async () => {
    const a = { workspaceRef: 'A', bindingRevision: 'a-v1' };
    const b = { workspaceRef: 'B', bindingRevision: 'b-v2' };
    vi.mocked(fetchAlwaysOnPins).mockImplementation(async target => ok(target?.workspaceRef === 'A' ? ['same'] : []));
    vi.mocked(setPrincipleAlwaysOnPin).mockResolvedValue({...ok(['same']), data: {...ok(['same']).data, principleId: 'same', pinned: true, softLimitExceeded: false}});
    const cards = renderHook(() => [useAlwaysOnPins(0, a), useAlwaysOnPins(0, b)] as const);
    await waitFor(() => expect(cards.result.current.every(c => c.pinReady)).toBe(true));
    expect(cards.result.current[0].pinnedIds.has('same')).toBe(true);
    expect(cards.result.current[1].pinnedIds.has('same')).toBe(false);
    await act(async () => { await cards.result.current[1].togglePin('same'); });
    expect(setPrincipleAlwaysOnPin).toHaveBeenCalledWith('same', true, b);
    expect(cards.result.current[1].pinnedIds.has('same')).toBe(true);
  });
  it('preserves an in-flight write across the last subscriber leaving and returning', async () => {
    pick('A');
    vi.mocked(fetchAlwaysOnPins).mockResolvedValue(ok([]));
    let deliver!: () => void;
    vi.mocked(setPrincipleAlwaysOnPin).mockImplementationOnce(() => new Promise(resolve => {
      deliver = () => resolve({...ok(['p']), data: {...ok(['p']).data, principleId: 'p', pinned: true, softLimitExceeded: false}});
    }));
    const original = renderHook(() => useAlwaysOnPins(0));
    await waitFor(() => expect(original.result.current.pinReady).toBe(true));
    let pending!: Promise<boolean>;
    act(() => { pending = original.result.current.togglePin('p'); });
    original.unmount();
    const reopened = renderHook(() => useAlwaysOnPins(0));
    expect(reopened.result.current.pinBusy).toBe(true);
    expect(await reopened.result.current.togglePin('p')).toBe(false);
    expect(fetchAlwaysOnPins).toHaveBeenCalledTimes(1);
    await act(async () => { deliver(); await pending; });
    expect(reopened.result.current.pinBusy).toBe(false);
    expect(reopened.result.current.pinnedIds.has('p')).toBe(true);
    vi.mocked(setPrincipleAlwaysOnPin).mockResolvedValueOnce({...ok([]), data: {...ok([]).data, principleId: 'p', pinned: false, softLimitExceeded: false}});
    await act(async () => { await reopened.result.current.togglePin('p'); });
    expect(setPrincipleAlwaysOnPin).toHaveBeenLastCalledWith('p', false, { workspaceRef: 'A', bindingRevision: '1' });
  });
  it('after a timed-out PUT, rereads the committed state only on explicit retry', async () => {
    pick('A');
    vi.mocked(fetchAlwaysOnPins).mockResolvedValue(ok([]));
    const panel = renderHook(() => useAlwaysOnPins(0));
    await waitFor(() => expect(panel.result.current.pinReady).toBe(true));
    vi.mocked(setPrincipleAlwaysOnPin).mockResolvedValueOnce({
      success: false, code: 'request_timeout', error: 'Timed out waiting for response',
    });
    // The server committed, but the client did not receive its response.
    vi.mocked(fetchAlwaysOnPins).mockResolvedValue(ok(['p']));
    await act(async () => { expect(await panel.result.current.togglePin('p')).toBe(false); });
    expect(fetchAlwaysOnPins).toHaveBeenCalledTimes(1);
    expect(panel.result.current.pinBusy).toBe(false);
    expect(panel.result.current.pinReady).toBe(false);
    expect(panel.result.current.pinReadFailed).toBe(true);
    expect(await panel.result.current.togglePin('p')).toBe(false);
    expect(setPrincipleAlwaysOnPin).toHaveBeenCalledTimes(1);
    await act(async () => { panel.result.current.retryPinRead(); });
    expect(panel.result.current.pinReady).toBe(true);
    expect(panel.result.current.pinnedIds.has('p')).toBe(true);
    expect(setPrincipleAlwaysOnPin).toHaveBeenCalledTimes(1);
  });
  it('unknown state cannot toggle after the read fails', async () => {
    pick('unreadable');
    vi.mocked(fetchAlwaysOnPins).mockResolvedValue({success:false, error:'offline'});
    const panel = renderHook(() => useAlwaysOnPins(1));
    await act(async () => {});
    expect(panel.result.current.pinReady).toBe(false);
    expect(await panel.result.current.togglePin('p')).toBe(false);
    expect(setPrincipleAlwaysOnPin).not.toHaveBeenCalled();
    expect(panel.result.current.pinReadFailed).toBe(true);
    vi.mocked(fetchAlwaysOnPins).mockResolvedValue(ok(['p']));
    await act(async () => { panel.result.current.retryPinRead(); });
    expect(panel.result.current.pinReady).toBe(true);
    expect(panel.result.current.pinReadFailed).toBe(false);
    expect(panel.result.current.pinnedIds.has('p')).toBe(true);
    expect(setPrincipleAlwaysOnPin).not.toHaveBeenCalled();
  });
});
