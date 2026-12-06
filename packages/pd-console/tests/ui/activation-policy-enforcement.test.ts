// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ActivationPage } from '../../src/ui/pages/activation/ActivationPage.js';

const { mockFetchAllActivations, mockFetchReview, mockDecision, mockFetchReceiptCounts } = vi.hoisted(() => ({
  mockFetchAllActivations: vi.fn(),
  mockFetchReview: vi.fn(),
  mockDecision: vi.fn(),
  mockFetchReceiptCounts: vi.fn(),
}));

vi.mock('../../src/ui/api.js', () => ({
  fetchAllActivations: () => mockFetchAllActivations(),
  fetchReceiptCounts: () => mockFetchReceiptCounts(),
  fetchLifecycleMetrics: vi.fn(async () => ({ success: false, error: 'not used' })),
  fetchOwnerDecisionLibrary: vi.fn(async () => ({ success: false, error: 'not used' })),
  disableActivation: vi.fn(),
  fetchRuleCodeOwnerReview: () => mockFetchReview(),
  fetchApprovedRuleRevisionPreview: vi.fn(async () => ({ success: false, error: 'not used' })),
  reviseApprovedRuleOnce: vi.fn(async () => ({ success: false, error: 'not used' })),
  proposePromptRevision: vi.fn(async () => ({ success: false, error: 'not used' })),
  ruleCodeDecision: (...args: unknown[]) => mockDecision(...args),
  pauseAllRuleCode: vi.fn(),
  releaseRuleCodePause: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

function ownerReview() {
  return {
    activation: { activationId: 'act-policy', artifactId: 'artifact-policy', action: 'code_tool_hook_shadow_activate' },
    artifact: {
      artifactId: 'artifact-policy', digest: 'sha256:policy',
      content: { rulePolicy: { version: 2, suggestedEnforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 } } },
    },
    readiness: { status: 'ready', evaluationId: 'e', failedChecks: [], evidenceSnapshot: { snapshotDigest: 'sha256:s', shadowSummary: { observed: null, matched: null, wouldBlock: null, wouldAllow: null, requireApproval: null, autoCorrect: null, errors: null, neutralControl: null, firstObservedAt: null, lastObservedAt: null }, safetyGateResults: [] } },
    controlState: { enforcement: 'eligible', version: 7 }, globalPause: null, decisions: [], ownerDecisionEnabled: true,
    runtimeCapability: { hostRuntimeVersion: 'openclaw-legacy@1', shadowEvidence: true },
    liveMetrics: { last24Hours: { eligible: null, matched: null, blocked: null, unhealthy: null, circuitTrips: 0, toolDistribution: null }, last7Days: { eligible: null, matched: null, blocked: null, unhealthy: null, circuitTrips: 0, toolDistribution: null }, representativeSamples: [] },
    behaviorDrift: { approvedBlockRate: null, liveBlockRate: null, delta: null },
  };
}

describe('ActivationPage RulePolicy enforcement selection', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'matchMedia', { writable: true, configurable: true, value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) });
    mockFetchAllActivations.mockResolvedValue({ success: true, data: { status: 'ok', activations: [{ activationId: 'act-policy', artifactId: 'artifact-policy', principleId: 'p', channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule', activatedAt: '2026-11-01T00:00:00.000Z', status: 'active' }] } });
    mockFetchReceiptCounts.mockResolvedValue({ success: false, error: 'not used' });
    mockFetchReview.mockResolvedValue({ success: true, data: ownerReview() });
    mockDecision.mockResolvedValue({ success: true, data: {} });
  });
  afterEach(cleanup);

  it('requires an explicit owner choice and sends exactly that choice on promote', async () => {
    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    const panel = await screen.findByTestId('policy-enforcement-choice');
    expect(panel.textContent).toContain('pages.activation.policyEnforcement.suggestion');
    const button = screen.getByText('pages.activation.confirmLive').closest('button');
    expect(button?.disabled).toBe(true);

    const selects = panel.querySelectorAll('select');
    fireEvent.change(selects[0], { target: { value: 'remind' } });
    fireEvent.change(selects[1], { target: { value: '2' } });
    fireEvent.change(selects[2], { target: { value: '1' } });
    expect(button?.disabled).toBe(false);
    if (button === null) throw new Error('promote button missing');
    fireEvent.click(button);

    expect(mockDecision).toHaveBeenCalledWith('act-policy', 'promote', expect.objectContaining({
      enforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
    }));
  });
});
