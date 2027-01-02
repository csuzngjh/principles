// @vitest-environment jsdom
/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1 ("未知不显示为零"): an Owner
 * reading the 7-day flow card must see an unread metric AS unreadable and a
 * partial total AS a lower bound — never a 0 that looks like a healthy empty
 * state. This mounts the real card, the real English dictionary and the REAL
 * route document (modified per case), so the copy and the rendering are both
 * proven.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { computeIngestionFlowStatus } from '../../src/server/routes/ingestion-flow-status.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const AS_OF = NOW.toISOString();

const state = vi.hoisted(() => ({ document: null as unknown, language: "en" }));

vi.mock('../../src/ui/api.js', () => ({
  fetchIngestionFlowStatus: vi.fn(async () => ({ success: true, data: state.document })),
  patchPainPerceptionFlag: vi.fn(async () => ({ success: false, error: 'not exercised' })),
  grantPainPerceptionConsent: vi.fn(async () => ({ success: false, error: 'not exercised' })),
  revokePainPerceptionConsent: vi.fn(async () => ({ success: false, error: 'not exercised' })),
}));

// Resolve the REAL English dictionary: a missing key would render as the key itself.
vi.mock('react-i18next', async () => {
  const en = (await import('../../src/ui/i18n/en.json')).default as Record<string, unknown>;
  const zh = (await import('../../src/ui/i18n/zh-CN.json')).default as Record<string, unknown>;
  const resolve = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), state.language === 'en' ? en : zh);
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        const value = resolve(key);
        const text = typeof value === 'string' ? value : String(options?.defaultValue ?? key);
        return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
      },
      i18n: { language: state.language },
    }),
  };
});

import { PainFlowStatusPanel } from '../../src/ui/pages/ingestion-status/PainFlowStatusPanel.js';

const dirs: string[] = [];
afterEach(() => {
  cleanup();
  state.language='en';
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The REAL route document of a fresh workspace, with per-case metric overrides. */
function documentWith(metrics: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-flow-card-'));
  dirs.push(workspace);
  fs.mkdirSync(path.join(workspace, '.pd'), { recursive: true });
  const base = computeIngestionFlowStatus(workspace, NOW) as unknown as Record<string, unknown>;
  return { ...base, ...extra, metrics: { ...(base.metrics as Record<string, unknown>), ...metrics } };
}

const unread = (reason: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  value: null, status: 'unavailable', reason, asOf: AS_OF, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null, ...extra,
});

async function mountAndExpand(document: Record<string, unknown>): Promise<HTMLElement> {
  state.document = document;
  const { container } = render(createElement(MemoryRouter, null, createElement(PainFlowStatusPanel)));
  const summary = await screen.findByRole('button', { name: /7-Day Pain Perception Flow/ });
  fireEvent.click(summary);
  return container;
}

function tile(label: string): string {
  return screen.getByText(label, { exact: true }).parentElement?.textContent ?? '';
}

describe('PainFlowStatusPanel — a metric is a number, "nothing recorded" or "unreadable"', () => {
  it.each([['en','Enabled but not authorized'],['zh-CN','已开启，尚未授权']])('renders no-grant status in %s without long overlapping machine text',async(language,label)=>{
    state.language=language;
    const document=documentWith({});
    const perception=document.perception as {hosts:Record<string,Record<string,unknown>>};
    expect(perception.hosts.codex).toMatchObject({ingestionFlagEnabled:true,consentDecision:'not_present',consentState:'flag_on_without_grant'});
    state.document=document;
    render(createElement(MemoryRouter,null,createElement(PainFlowStatusPanel)));
    const status=await screen.findByTestId('consent-state-codex');
    expect(status.textContent).toBe(label);
    const details=screen.getByTestId('consent-technical-codex');
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.textContent).toContain('flag_on_without_grant');
    expect(status.closest('dl')?.classList.contains('break-words')).toBe(true);
  });

  it('an unread store renders every tile as unreadable, with the reason on the page — no zero anywhere', async () => {
    const reason = 'trajectory_db_unreadable:SQLITE_NOTADB';
    const allUnread = {
      totalUserTurns: unread(reason), activeInbox: unread(reason), approvedLast7d: unread(reason),
      acknowledgedLast7d: unread(reason), dismissedLast7d: unread(reason), painEventsLast7d: unread(reason),
    };
    await mountAndExpand(documentWith(allUnread, { degraded: true, degradationReason: reason, hasConfirmableCandidates: null }));

    for (const label of ['Deduplicated Turns', 'Active Inbox', 'Confirmed (7d)', 'Acknowledged (7d)', 'Dismissed (7d)', 'Canonical Pain (7d)']) {
      expect(tile(label), label).toMatch(/unreadable$/);
    }
    expect(tile('Deduplicated Turns')).not.toMatch(/0$/);
    expect(screen.getByText(/shown as unreadable instead of 0/).textContent).toContain('trajectory_db_unreadable');
  });

  it('a total with unreadable parts is shown as its lower bound, not as the sum of what was readable', async () => {
    await mountAndExpand(documentWith({
      totalUserTurns: unread('table_missing:user_turns', { knownLowerBound: 3 }),
    }));
    expect(tile('Deduplicated Turns')).toMatch(/≥ 3 \(some sources unreadable\)$/);
    expect(tile('Deduplicated Turns')).not.toMatch(/\s3$/);
  });

  it('a fresh workspace shows "nothing recorded", apart from both a zero and a failure', async () => {
    const container = await mountAndExpand(documentWith({}));
    expect(tile('Deduplicated Turns')).toMatch(/nothing recorded$/);
    expect(container.textContent).not.toContain('unreadable');
  });

  it('the header says the pending count is unknown when the inbox could not be read', async () => {
    await mountAndExpand(documentWith(
      { activeInbox: unread('pain_inbox_unreadable:SQLITE_ERROR') },
      { hasConfirmableCandidates: null, degraded: false },
    ));
    const summary = screen.getByRole('button', { name: /7-Day Pain Perception Flow/ });
    expect(summary.textContent).toContain('pending count unknown');
    expect(summary.textContent).not.toMatch(/0 pending/);
  });
});
