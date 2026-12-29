/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1: the Console client reads
 * each flow metric as a value-or-unknown. It must accept exactly what the real
 * route emits — including `null` for an unread metric — and must refuse a
 * document that presents an unread metric as a number, so an unread value can
 * never reach a card as 0.
 *
 * The base document is the REAL route output for a fresh workspace, so the
 * client validator is pinned to the producer instead of to a hand-written copy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeIngestionFlowStatus } from '../../src/server/routes/ingestion-flow-status.js';
import { fetchIngestionFlowStatus } from '../../src/ui/api-pain-perception.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const AS_OF = NOW.toISOString();
const SINCE = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function realDocument(): Record<string, unknown> {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-flow-client-'));
  dirs.push(workspace);
  fs.mkdirSync(path.join(workspace, '.pd'), { recursive: true });
  return computeIngestionFlowStatus(workspace, NOW) as unknown as Record<string, unknown>;
}

function known(value: number): Record<string, unknown> {
  return { value, status: 'known', reason: null, asOf: AS_OF, lastVerifiedAt: AS_OF, coverageStart: SINCE, knownLowerBound: null };
}

function unread(reason: string): Record<string, unknown> {
  return { value: null, status: 'unavailable', reason, asOf: AS_OF, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null };
}

function withMetrics(metrics: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const base = realDocument();
  return { ...base, ...extra, metrics: { ...(base.metrics as Record<string, unknown>), ...metrics } };
}

async function fetchDocument(document: unknown): Promise<ReturnType<typeof fetchIngestionFlowStatus>> {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: document }),
  })));
  return fetchIngestionFlowStatus();
}

describe('fetchIngestionFlowStatus — each metric is a value or unknown (§7.1)', () => {
  it('accepts the real route document for a fresh workspace: nothing recorded, no zeros', async () => {
    const result = await fetchDocument(realDocument());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.metrics.totalUserTurns).toMatchObject({ value: null, status: 'empty' });
    expect(result.data.hasConfirmableCandidates).toBe(false);
  });

  it('keeps known values, unread metrics with their reason, and an unknown candidate flag', async () => {
    const document = withMetrics(
      {
        totalUserTurns: { ...unread('table_missing:user_turns'), knownLowerBound: 3, coverageStart: SINCE },
        userTurns: { openclaw: unread('table_missing:user_turns'), codex: known(2), workbuddy: known(1) },
        activeInbox: unread('pain_inbox_unreadable:SQLITE_ERROR'),
      },
      { degraded: true, hasConfirmableCandidates: null, degradationReason: 'table_missing:user_turns' },
    );
    const result = await fetchDocument(document);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.metrics.totalUserTurns).toMatchObject({ value: null, status: 'unavailable', knownLowerBound: 3 });
    expect(result.data.metrics.userTurns.codex).toMatchObject({ value: 2, status: 'known' });
    expect(result.data.metrics.activeInbox.reason).toBe('pain_inbox_unreadable:SQLITE_ERROR');
    expect(result.data.hasConfirmableCandidates).toBeNull();
  });

  it('refuses the previous number-only shape instead of reading it', async () => {
    const previous = { ...realDocument(), counts: { totalUserTurns: 5, activeInboxCount: 3 } };
    delete previous.metrics;
    expect((await fetchDocument(previous)).success).toBe(false);
  });

  it.each([
    ['an unread metric that carries a number', { ...unread('table_missing:x'), value: 0 }],
    ['a known metric without a value', { ...known(4), value: null }],
    ['a negative count', known(-1)],
    ['a fractional count', known(1.5)],
    ['a status the client cannot read', { ...known(1), status: 'pending' }],
    ['a metric that is not an object', 7],
  ])('refuses %s', async (_case, metric) => {
    const document = withMetrics({ painEventsLast7d: metric });
    expect((await fetchDocument(document)).success).toBe(false);
  });

  it('refuses a missing metric key rather than inventing one', async () => {
    const document = withMetrics({});
    delete (document.metrics as Record<string, unknown>).approvedLast7d;
    expect((await fetchDocument(document)).success).toBe(false);
  });
});
