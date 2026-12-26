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

// SPEC-PD-RULE-POLICY-IMPACT-001 R1 (D02/D05): the levels come from the server.
describe('ActivationPage RulePolicy enforcement: the levels the server offers', () => {
  const TOOL_CALL_WITHOUT_REMIND = {
    evaluationPoint: 'tool_call', allowedStarts: ['observe', 'block'],
    unavailable: [{ start: 'remind', reason: 'host_capability_unavailable' }, { start: 'pushback', reason: 'incompatible_enforcement' }],
  };
  const TURN_END_WITH_PUSHBACK = {
    evaluationPoint: 'turn_end', allowedStarts: ['observe', 'pushback'],
    unavailable: [{ start: 'remind', reason: 'incompatible_enforcement' }, { start: 'block', reason: 'incompatible_enforcement' }],
  };
  const ACTIVATIONS = (action: string) => ({
    success: true,
    data: { status: 'ok', activations: [{ activationId: 'act-policy', artifactId: 'artifact-policy', principleId: 'p', channel: 'code_tool_hook', action, targetRef: 'impl://rule', activatedAt: '2026-11-01T00:00:00.000Z', status: 'active' }] },
  });
  function optionStates(select: HTMLElement): Array<[string, boolean, string]> {
    return Array.from(select.querySelectorAll('option')).map((option) => {
      const element = option as HTMLOptionElement;
      return [element.value, element.disabled, element.textContent ?? ''];
    });
  }

  beforeEach(() => {
    Object.defineProperty(globalThis, 'matchMedia', { writable: true, configurable: true, value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) });
    mockFetchAllActivations.mockResolvedValue(ACTIVATIONS('code_tool_hook_shadow_activate'));
    mockFetchReceiptCounts.mockResolvedValue({ success: false, error: 'not used' });
    mockDecision.mockResolvedValue({ success: true, data: {} });
  });
  afterEach(cleanup);

  it('lists every level, keeps the refused ones visible with the server\'s reason, states where the rule is checked, and never submits a refused one', async () => {
    mockFetchReview.mockResolvedValue({ success: true, data: { ...ownerReview(), policyEnforcementOptions: TOOL_CALL_WITHOUT_REMIND } });
    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    const panel = await screen.findByTestId('policy-enforcement-choice');
    const start = screen.getByTestId('policy-enforcement-start-act-policy');
    expect(optionStates(start)).toEqual([
      ['', false, 'pages.activation.policyEnforcement.choose'],
      ['observe', false, 'pages.activation.policyEnforcement.start.observe'],
      ['remind', true, 'pages.activation.policyEnforcement.start.remind · pages.activation.policyEnforcement.unavailable.host_capability_unavailable'],
      ['block', false, 'pages.activation.policyEnforcement.start.block'],
      ['pushback', true, 'pages.activation.policyEnforcement.start.pushback · pages.activation.policyEnforcement.unavailable.incompatible_enforcement'],
    ]);
    expect(screen.getByTestId('policy-enforcement-start-act-policy-point').textContent).toBe('pages.activation.policyEnforcement.point.tool_call');
    // The artifact suggests remind; this host has no channel for it, so the suggestion cannot be applied.
    expect(screen.getByTestId('apply-suggestion-act-policy').hasAttribute('disabled')).toBe(true);

    // Picking the refused level changes nothing: it is still "no level chosen".
    fireEvent.change(start, { target: { value: 'remind' } });
    fireEvent.change(panel.querySelectorAll('select')[2]!, { target: { value: '1' } });
    const button = screen.getByText('pages.activation.confirmLive').closest('button');
    expect(button?.disabled).toBe(true);

    fireEvent.change(start, { target: { value: 'block' } });
    expect(button?.disabled).toBe(false);
    if (button === null) throw new Error('promote button missing');
    fireEvent.click(button);
    expect(mockDecision).toHaveBeenCalledWith('act-policy', 'promote', expect.objectContaining({
      enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    }));
  });

  it('a shadow rule whose approved level cannot act is not offered "continue" with that level; a new level restarts the observation', async () => {
    mockFetchReview.mockResolvedValue({
      success: true,
      data: {
        ...ownerReview(),
        policyEnforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
        policyEnforcementOptions: TURN_END_WITH_PUSHBACK,
      },
    });
    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    const panel = await screen.findByTestId('policy-enforcement-choice');
    expect(screen.getByTestId('policy-enforcement-configured').textContent).toBe('pages.activation.policyEnforcement.configuredLabel: pages.activation.policyEnforcement.start.remind');
    expect(screen.getByTestId('policy-enforcement-restart').textContent).toContain('pages.activation.policyEnforcement.restartHint');
    expect(screen.getByText('pages.activation.continueObserving').closest('button')?.disabled).toBe(true);

    const restart = screen.getByTestId('restart-with-level-act-policy');
    expect(restart.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByTestId('policy-enforcement-start-act-policy'), { target: { value: 'block' } });
    expect(restart.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByTestId('policy-enforcement-start-act-policy'), { target: { value: 'pushback' } });
    fireEvent.change(panel.querySelectorAll('select')[2]!, { target: { value: '2' } });
    expect(restart.hasAttribute('disabled')).toBe(false);
    fireEvent.click(restart);
    expect(mockDecision).toHaveBeenCalledWith('act-policy', 'recover-to-shadow', expect.objectContaining({
      reasonCode: 'restart_shadow_observation',
      enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 2 },
    }));
  });

  it('a live rule whose level cannot act offers the restart with a level that can act', async () => {
    const live = 'code_tool_hook_live_activate';
    mockFetchAllActivations.mockResolvedValue(ACTIVATIONS(live));
    const base = ownerReview();
    mockFetchReview.mockResolvedValue({
      success: true,
      data: {
        ...base,
        activation: { ...base.activation, action: live },
        repairHost: 'openclaw',
        policyEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 },
        policyEnforcementOptions: TURN_END_WITH_PUSHBACK,
      },
    });
    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    const panel = await screen.findByTestId('policy-enforcement-choice');
    expect(screen.getByTestId('policy-enforcement-configured').textContent).toBe('pages.activation.policyEnforcement.configuredLabel: pages.activation.policyEnforcement.start.block');
    expect(screen.getByTestId('policy-enforcement-start-act-policy-point').textContent).toBe('pages.activation.policyEnforcement.point.turn_end');

    const restart = screen.getByTestId('restart-with-level-act-policy');
    expect(restart.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByTestId('policy-enforcement-start-act-policy'), { target: { value: 'pushback' } });
    fireEvent.change(panel.querySelectorAll('select')[2]!, { target: { value: '0' } });
    expect(restart.hasAttribute('disabled')).toBe(false);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    mockDecision.mockClear();
    fireEvent.click(restart);
    expect(mockDecision).not.toHaveBeenCalled();
    fireEvent.click(restart);
    confirm.mockRestore();
    expect(mockDecision).toHaveBeenCalledWith('act-policy', 'recover-to-shadow', expect.objectContaining({
      reasonCode: 'repair_incompatible_live', confirmed: true, hostKind: 'openclaw',
      controlVersion: 7, artifactId: 'artifact-policy', artifactDigest: 'sha256:policy',
      enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 },
    }));
  });

  it('without a judgement from the server nothing is refused and no check point is stated', async () => {
    mockFetchReview.mockResolvedValue({ success: true, data: ownerReview() });
    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    await screen.findByTestId('policy-enforcement-choice');
    expect(optionStates(screen.getByTestId('policy-enforcement-start-act-policy')).map(([value, disabled]) => [value, disabled])).toEqual([
      ['', false], ['observe', false], ['remind', false], ['block', false], ['pushback', false],
    ]);
    expect(screen.queryByTestId('policy-enforcement-start-act-policy-point')).toBeNull();
    expect(screen.queryByTestId('policy-enforcement-restart')).toBeNull();
  });
});
