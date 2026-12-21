// @vitest-environment jsdom
/**
 * Spec rule-policy-continue-observing-enforcement, task 5.3 (Requirements 3.2, 3.3, 3.4), page level.
 * The REAL ActivationPage is mounted with the REAL locale files and the REAL payload validator, so this
 * proves: the notice sits in the card it belongs to, the recovery path it promises ("Continue observing")
 * is a real button on that card, and a live activation is never sent to a button it does not have.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ActivationPage } from '../../src/ui/pages/activation/ActivationPage.js';
import { projectEvaluabilityNotice } from '../../src/ui/pages/activation/activation-evaluability-notice.js';
import { validateActivations } from '../../src/ui/utils/validators.js';

type Locale = Record<string, unknown>;
const load = (name: string): Locale => JSON.parse(readFileSync(join(__dirname, '../../src/ui/i18n', name + '.json'), 'utf8')) as Locale;
const zh = load('zh-CN');
const en = load('en');
function lookup(locale: Locale, key: string): string {
  let node: unknown = locale;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, part)) return `MISSING:${key}`;
    node = (node as Locale)[part];
  }
  return typeof node === 'string' ? node : `MISSING:${key}`;
}

const state = vi.hoisted(() => ({ lang: 'en', activations: [] as unknown[], reviewFor: (_id: string) => null as unknown }));
vi.mock('../../src/ui/api.js', () => ({
  fetchAllActivations: async () => ({ success: true, data: { status: 'ok', activations: state.activations } }),
  fetchReceiptCounts: async () => ({ success: false, error: 'not used' }),
  fetchLifecycleMetrics: async () => ({ success: false, error: 'not used' }),
  fetchOwnerDecisionLibrary: async () => ({ success: false, error: 'not used' }),
  disableActivation: vi.fn(),
  fetchRuleCodeOwnerReview: async (id: string) => ({ success: true, data: state.reviewFor(id) }),
  fetchApprovedRuleRevisionPreview: async () => ({ success: false, error: 'not used' }),
  reviseApprovedRuleOnce: vi.fn(),
  proposePromptRevision: vi.fn(),
  ruleCodeDecision: vi.fn(),
  pauseAllRuleCode: vi.fn(),
  releaseRuleCodePause: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((acc, [n, v]) => acc.replaceAll(`{{${n}}}`, String(v)), lookup(state.lang === 'zh-CN' ? zh : en, key)),
    i18n: { language: state.lang },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

const SHADOW = 'code_tool_hook_shadow_activate';
const LIVE = 'code_tool_hook_live_activate';
function record(activationId: string, action: string, extra: Record<string, unknown> = {}) {
  return {
    activationId, artifactId: `artifact-${activationId}`, principleId: `principle-${activationId}`, channel: 'code_tool_hook',
    action, targetRef: `impl://${activationId}`, activatedAt: '2026-11-01T00:00:00.000Z', status: 'active', ...extra,
  };
}
function review(activationId: string, action: string) {
  return {
    activation: { activationId, artifactId: `artifact-${activationId}`, action },
    artifact: { artifactId: `artifact-${activationId}`, digest: 'sha256:x', content: { rulePolicy: { version: 2 } } },
    readiness: { status: 'ready', evaluationId: 'e', failedChecks: [], evidenceSnapshot: { snapshotDigest: 'sha256:s', shadowSummary: { observed: null, matched: null, wouldBlock: null, wouldAllow: null, requireApproval: null, autoCorrect: null, errors: null, neutralControl: null, firstObservedAt: null, lastObservedAt: null }, safetyGateResults: [] } },
    controlState: { enforcement: 'eligible', version: 1 }, globalPause: null, decisions: [], ownerDecisionEnabled: true,
    runtimeCapability: { hostRuntimeVersion: 'openclaw-legacy@1', shadowEvidence: true },
    liveMetrics: { last24Hours: { eligible: null, matched: null, blocked: null, unhealthy: null, circuitTrips: 0, toolDistribution: null }, last7Days: { eligible: null, matched: null, blocked: null, unhealthy: null, circuitTrips: 0, toolDistribution: null }, representativeSamples: [] },
    behaviorDrift: { approvedBlockRate: null, liveBlockRate: null, delta: null },
  };
}
/** Runs the payload through the real validator, as the API layer does. */
function mountPage(records: Record<string, unknown>[], lang: 'en' | 'zh-CN' = 'en') {
  const parsed = validateActivations({ status: 'ok', activations: records });
  if (parsed === null) throw new Error('validator rejected the whole payload');
  state.activations = parsed.activations;
  state.lang = lang;
  state.reviewFor = (id) => {
    const r = records.find(x => x['activationId'] === id);
    return r === undefined ? null : review(id, String(r['action']));
  };
  return render(createElement(MemoryRouter, null, createElement(ActivationPage)));
}
const MISSING = { evaluable: false, reasonCode: 'enforcement_missing' };
const NOTICE = (id: string) => `activation-evaluability-${id}`;

beforeEach(() => {
  Object.defineProperty(globalThis, 'matchMedia', { writable: true, configurable: true, value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) });
});
afterEach(cleanup);

describe('ActivationPage evaluability notice (task 5.3)', () => {
  it.each([['zh-CN', zh], ['en', en]] as const)(
    'two activations: only the broken one shows the notice, inside its own card, and that card has the Continue-observing button it promises (%s)',
    async (lang, locale) => {
      mountPage([record('act-broken', SHADOW, { evaluability: MISSING }), record('act-fine', SHADOW, { evaluability: { evaluable: true } })], lang);
      const brokenCard = await screen.findByTestId('activation-card-act-broken');
      const fineCard = await screen.findByTestId('activation-card-act-fine');
      expect(screen.getAllByTestId(/^activation-evaluability-/)).toHaveLength(1);
      const notice = within(brokenCard).getByTestId(NOTICE('act-broken'));
      expect(within(fineCard).queryByTestId(NOTICE('act-broken'))).toBeNull();
      expect(within(fineCard).queryByTestId(/^activation-evaluability-/)).toBeNull();
      expect(notice.getAttribute('data-kind')).toBe('not_running');
      const continueLabel = lookup(locale, 'pages.activation.continueObserving');
      expect(continueLabel).not.toContain('MISSING:');
      expect(lang === 'zh-CN' ? continueLabel : continueLabel.toLowerCase()).toContain(lang === 'zh-CN' ? '继续观察' : 'continue observing');
      expect(notice.textContent).toContain(lookup(locale, 'pages.activation.evaluability.notRunningTitle'));
      expect(notice.textContent).toContain(continueLabel);
      await waitFor(() => expect(within(brokenCard).getByRole('button', { name: continueLabel })).toBeTruthy());
    },
  );

  it('a LIVE activation with enforcement_missing is not told to press a button it does not have', async () => {
    mountPage([record('act-live', LIVE, { evaluability: MISSING, promotedAt: '2026-11-02T00:00:00.000Z' })]);
    const card = await screen.findByTestId('activation-card-act-live');
    await waitFor(() => expect(within(card).getByTestId('owner-review-act-live')).toBeTruthy());
    expect(within(card).queryByRole('button', { name: lookup(en, 'pages.activation.continueObserving') })).toBeNull();
    expect(within(card).getByRole('button', { name: lookup(en, 'pages.activation.emergencyDeactivate') })).toBeTruthy();
    const text = within(card).getByTestId(NOTICE('act-live')).textContent ?? '';
    expect(text).toContain(lookup(en, 'pages.activation.evaluability.reason.enforcementMissing'));
    expect(text).toContain(lookup(en, 'pages.activation.evaluability.next.generic'));
    expect(text).not.toContain(lookup(en, 'pages.activation.evaluability.next.enforcementMissing'));
    expect(text.toLowerCase()).not.toContain('continue observing');
  });

  it('a LIVE activation with enforcement_missing gets the generic next step in zh-CN too', async () => {
    mountPage([record('act-live', LIVE, { evaluability: MISSING })], 'zh-CN');
    const text = (await screen.findByTestId(NOTICE('act-live'))).textContent ?? '';
    expect(text).toContain(lookup(zh, 'pages.activation.evaluability.next.generic'));
    expect(text).not.toContain('继续观察');
  });

  it('a malformed evaluability payload goes through the validator to the unknown notice, never to running or not-running', async () => {
    mountPage([record('act-bad', SHADOW, { evaluability: { evaluable: false } })]);
    const notice = await screen.findByTestId(NOTICE('act-bad'));
    expect(notice.getAttribute('data-kind')).toBe('unknown');
    expect(notice.textContent).toContain(lookup(en, 'pages.activation.evaluability.unknownTitle'));
    expect(notice.textContent).not.toContain(lookup(en, 'pages.activation.evaluability.notRunningTitle'));
  });

  it('a deactivated activation shows no notice on the page even when its payload says not evaluable', async () => {
    mountPage([record('act-off', SHADOW, { status: 'deactivated', deactivatedAt: '2026-11-03T00:00:00.000Z', evaluability: MISSING })]);
    await screen.findByTestId('activation-card-act-off');
    expect(screen.queryByTestId(NOTICE('act-off'))).toBeNull();
  });
});

describe('projectEvaluabilityNotice next action by activation action', () => {
  it('shadow keeps the Continue-observing next step; live gets the generic one; other codes are unaffected', () => {
    const next = 'pages.activation.evaluability.next.enforcementMissing';
    expect(projectEvaluabilityNotice({ evaluable: false, reasonCode: 'enforcement_missing' }, SHADOW)).toMatchObject({ nextActionKey: next });
    expect(projectEvaluabilityNotice({ evaluable: false, reasonCode: 'enforcement_missing' })).toMatchObject({ nextActionKey: next });
    expect(projectEvaluabilityNotice({ evaluable: false, reasonCode: 'enforcement_missing' }, LIVE))
      .toMatchObject({ reasonKey: 'pages.activation.evaluability.reason.enforcementMissing', nextActionKey: 'pages.activation.evaluability.next.generic' });
    expect(projectEvaluabilityNotice({ evaluable: false, reasonCode: 'artifact_digest_mismatch' }, LIVE))
      .toMatchObject({ nextActionKey: 'pages.activation.evaluability.next.artifactDigestMismatch' });
  });
});
