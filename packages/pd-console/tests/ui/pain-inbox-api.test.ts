/**
 * Pain Inbox API client (`ui/api-pain-perception.ts`): `assistantContextKind`
 * decides which label the Owner reads on an AI-reply context — "Referenced AI
 * reply" (the Owner's own back-reference) or "Related AI reply (inferred)".
 * The field crosses the server → browser boundary, so the client validates it
 * like every other untrusted field: only the two known kinds survive, anything
 * else degrades to "no kind", which the tab renders with the conservative
 * inferred label. The real `fetchPainInbox` runs against a stubbed fetch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPainInbox } from '../../src/ui/api-pain-perception.js';

vi.stubGlobal('fetch', vi.fn());

const item = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  id: 'item-1',
  source: 'openclaw',
  hostKind: 'openclaw',
  signalKind: 'mid_confidence_correction',
  excerpt: '这个不对',
  createdAt: '2026-12-20T08:00:00.000Z',
  expiresAt: '2026-12-27T08:00:00.000Z',
  status: 'inbox_candidate',
  ...overrides,
});

async function listItems(items: unknown[]) {
  vi.mocked(fetch).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ items, snoozedCount: 0 }),
  } as Response);
  const result = await fetchPainInbox();
  if (!result.success) throw new Error(result.error);
  return result.data.items;
}

describe('fetchPainInbox — assistantContextKind', () => {
  afterEach(() => {
    vi.mocked(fetch).mockReset();
  });

  it('keeps the two known kinds so the tab can tell a reference from an inference', async () => {
    const items = await listItems([
      item({ id: 'explicit-1', assistantContext: 'reply A', assistantContextKind: 'explicit' }),
      item({ id: 'inferred-1', assistantContext: 'reply B', assistantContextKind: 'inferred' }),
    ]);
    expect(items.map((entry) => [entry.itemId, entry.assistantContext, entry.assistantContextKind])).toEqual([
      ['explicit-1', 'reply A', 'explicit'],
      ['inferred-1', 'reply B', 'inferred'],
    ]);
  });

  it('drops an unknown kind instead of trusting it (the context text itself is kept)', async () => {
    const items = await listItems([
      item({ id: 'word-1', assistantContext: 'reply', assistantContextKind: 'referenced' }),
      item({ id: 'bool-1', assistantContext: 'reply', assistantContextKind: true }),
      item({ id: 'null-1', assistantContext: 'reply', assistantContextKind: null }),
    ]);
    expect(items).toHaveLength(3);
    for (const entry of items) {
      expect(entry.assistantContext).toBe('reply');
      expect(entry.assistantContextKind).toBeUndefined();
    }
  });

  it('parses an item from a server that does not send the kind yet (no kind, not a failure)', async () => {
    const items = await listItems([item({ id: 'legacy-1', assistantContext: 'reply' })]);
    expect(items).toHaveLength(1);
    expect(items[0]?.assistantContext).toBe('reply');
    expect(items[0]?.assistantContextKind).toBeUndefined();
  });

  it('requests the list from the pain-inbox route and applies the host filter', async () => {
    await listItems([]);
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith(
      '/api/pain-inbox',
      expect.objectContaining({ headers: expect.objectContaining({ 'Content-Type': 'application/json' }) }),
    );
    await fetchPainInbox('codex', { includeSnoozed: true });
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith('/api/pain-inbox?host=codex&includeSnoozed=true', expect.anything());
  });
});
