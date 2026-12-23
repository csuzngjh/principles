// @vitest-environment jsdom
/**
 * Pain Inbox context label (PR #3246).
 *
 * The AI-reply context on a candidate can come from two places: the Owner's
 * own back-reference, or an inferred "latest turn before the message". The
 * tab must not present the inferred one as if the Owner had pointed at it.
 * The tab is mounted for real with the REAL locale files, so what is asserted
 * is the Owner-facing copy in both languages.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PainInboxTab } from '../../src/ui/pages/pain/PainInboxTab.js';

type Locale = Record<string, unknown>;
const load = (name: string): Locale =>
  JSON.parse(readFileSync(join(__dirname, '../../src/ui/i18n', name + '.json'), 'utf8')) as Locale;
const zh = load('zh-CN');
const en = load('en');
function lookup(locale: Locale, key: string): string | undefined {
  let node: unknown = locale;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, part)) return undefined;
    node = (node as Locale)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

const lang = vi.hoisted(() => ({ current: 'en' }));
const served = vi.hoisted(() => ({ items: [] as unknown[] }));

vi.mock('../../src/ui/api.js', () => ({
  fetchPainInbox: vi.fn(async () => ({ success: true, data: { items: served.items, snoozedCount: 0 } })),
  fetchPainPerceptionConfig: vi.fn(async () => ({ success: false, error: 'not needed for this test' })),
  approvePainInboxItem: vi.fn(),
  dismissPainInboxItem: vi.fn(),
  snoozePainInboxItem: vi.fn(),
  unsnoozePainInboxItem: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const template = lookup(lang.current === 'zh-CN' ? zh : en, key) ?? `MISSING:${key}`;
      return Object.entries(options ?? {}).reduce((acc, [name, value]) => acc.replaceAll(`{{${name}}}`, String(value)), template);
    },
    i18n: { language: lang.current },
  }),
}));

afterEach(() => { cleanup(); lang.current = 'en'; served.items = []; });

const contextItem = (id: string, kind?: 'explicit' | 'inferred') => ({
  itemId: id,
  source: 'openclaw',
  hostKind: 'openclaw',
  signalKind: 'mid_confidence_correction',
  excerpt: `feedback ${id}`,
  assistantContext: `reply text ${id}`,
  ...(kind === undefined ? {} : { assistantContextKind: kind }),
  reasoning: null,
  confidence: null,
  emotionTone: null,
  createdAt: '2026-12-20T08:00:00.000Z',
  expiresAt: '2026-12-27T08:00:00.000Z',
  snoozedUntil: null,
  status: 'inbox_candidate',
});

async function mount() {
  const view = render(createElement(MemoryRouter, null, createElement(PainInboxTab)));
  await screen.findByText('feedback no-kind', undefined, { timeout: 5000 });
  return view;
}

const strongTexts = () => Array.from(document.querySelectorAll('strong')).map((node) => node.textContent);

describe('PainInboxTab — AI-reply context label', () => {
  it('labels an Owner-referenced reply as referenced, and an inferred one as inferred', async () => {
    served.items = [contextItem('explicit', 'explicit'), contextItem('inferred', 'inferred'), contextItem('no-kind')];
    await mount();
    const labels = strongTexts();
    expect(labels.filter((text) => text === 'Referenced AI reply')).toHaveLength(1);
    expect(labels.filter((text) => text === 'Related AI reply (inferred)')).toHaveLength(2);
  });

  it('shows the same distinction in the zh-CN copy', async () => {
    lang.current = 'zh-CN';
    served.items = [contextItem('explicit', 'explicit'), contextItem('inferred', 'inferred'), contextItem('no-kind')];
    await mount();
    const labels = strongTexts();
    expect(labels.filter((text) => text === '相关 AI 回复')).toHaveLength(1);
    expect(labels.filter((text) => text === '相关 AI 回复（推断）')).toHaveLength(2);
  });

  it('never labels a reply as referenced when the server sent no kind', async () => {
    served.items = [contextItem('no-kind')];
    await mount();
    expect(strongTexts()).not.toContain('Referenced AI reply');
    expect(strongTexts()).toContain('Related AI reply (inferred)');
  });
});
