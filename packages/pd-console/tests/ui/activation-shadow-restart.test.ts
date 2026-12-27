// @vitest-environment jsdom
/**
 * Restart observation: a shadow activation whose evidence window can no longer be reconstructed
 * (`policy_shadow_aggregate_only`) must tell the Owner so without asserting a cause the page
 * cannot verify, and the restart button must send the reason code the store keys on.
 *
 * Mounts the REAL card and resolves the REAL English dictionary, so a missing key or a changed
 * copy fails here instead of in the browser.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ActivationFactCard } from '../../src/ui/pages/activation/ActivationPage.js';

const { ruleCodeDecisionMock, fetchRuleCodeOwnerReviewMock, reviewFixture } = vi.hoisted(() => ({
  ruleCodeDecisionMock: vi.fn(),
  fetchRuleCodeOwnerReviewMock: vi.fn(),
  reviewFixture: {
    activation: { activationId: 'act-1', artifactId: 'artifact-1', action: 'code_tool_hook_shadow_activate' },
    artifact: { artifactId: 'artifact-1', digest: 'sha256:artifact-1', content: {} },
    readiness: {
      status: 'unavailable',
      evaluationId: 'eval-1',
      failedChecks: [{ checkId: 'runtime_shadow_evidence', reasonCode: 'shadow_telemetry_source_unavailable' }],
      criteria: [],
      evidenceSnapshot: {
        snapshotDigest: 'sha256:snapshot',
        shadowSummary: {
          observed: null, matched: null, wouldBlock: null, wouldAllow: null, requireApproval: null,
          autoCorrect: null, errors: null, neutralControl: null, applicableJudgments: null,
          triggerRate: null, unknownRate: null, firstObservedAt: null, lastObservedAt: null,
          unavailableReason: 'policy_shadow_aggregate_only',
        },
        safetyGateResults: [],
      },
    },
    controlState: { enforcement: 'eligible', version: 1 },
    globalPause: null,
    decisions: [],
    ownerDecisionEnabled: true,
    runtimeCapability: { hostRuntimeVersion: 'openclaw-legacy@1', shadowEvidence: true },
    liveMetrics: {
      last24Hours: { eligible: null, matched: null, blocked: null, unhealthy: null, circuitTrips: 0, toolDistribution: null },
      last7Days: { eligible: null, matched: null, blocked: null, unhealthy: null, circuitTrips: 0, toolDistribution: null },
      representativeSamples: [],
    },
    behaviorDrift: { approvedBlockRate: null, liveBlockRate: null, delta: null },
  },
}));

beforeEach(() => {
  ruleCodeDecisionMock.mockReset();
  fetchRuleCodeOwnerReviewMock.mockReset();
  fetchRuleCodeOwnerReviewMock.mockResolvedValue({ success: true, data: reviewFixture });
});

vi.mock('../../src/ui/api.js', () => ({
  fetchAllActivations: vi.fn(),
  disableActivation: vi.fn(),
  fetchLifecycleMetrics: vi.fn(),
  fetchReceiptCounts: vi.fn(),
  fetchRuleCodeOwnerReview: fetchRuleCodeOwnerReviewMock,
  fetchApprovedRuleRevisionPreview: vi.fn(async () => ({
    success: true, data: { status: 'refused', reason: 'unavailable', nextAction: 'Keep observing.' },
  })),
  reviseApprovedRuleOnce: vi.fn(),
  proposePromptRevision: vi.fn(),
  ruleCodeDecision: ruleCodeDecisionMock,
  pauseAllRuleCode: vi.fn(),
  releaseRuleCodePause: vi.fn(),
}));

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

afterEach(() => { cleanup(); });

function mount(ownerDecisionEnabled: boolean, readiness: Partial<typeof reviewFixture.readiness> = {}) {
  const onChanged = vi.fn();
  fetchRuleCodeOwnerReviewMock.mockResolvedValue({ success: true, data: { ...reviewFixture, ownerDecisionEnabled, readiness: { ...reviewFixture.readiness, ...readiness } } });
  render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
    record: {
      activationId: 'act-1', artifactId: 'artifact-1', principleId: 'principle-1', channel: 'code_tool_hook',
      action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule-1', activatedAt: '2026-06-01T10:00:00.000Z', status: 'active',
    } as Parameters<typeof ActivationFactCard>[0]['record'],
    receiptCount: { principleId: 'principle-1', presenceCount: 188, effectCount: 2, lastEffectAt: null },
    lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged,
  })));
  return onChanged;
}

describe('ActivationFactCard — restart observation', () => {
  it('T16 does not attribute principle totals to one RulePolicy activation', async () => {
    mount(true);
    await screen.findByTestId('shadow-history-incomplete-act-1');
    expect(screen.queryByTestId('activation-receipts-act-1')).toBeNull();
  });

  it('T05 does not offer continued waiting to recover a lost window', async () => {
    mount(true);
    await screen.findByTestId('shadow-history-incomplete-act-1');
    expect(screen.queryByRole('button', { name: 'Continue observing' })).toBeNull();
  });

  it('names the incomplete history and restarts with the reason code the store requires', async () => {
    const onChanged = mount(true);
    ruleCodeDecisionMock.mockResolvedValueOnce({ success: true, data: { sourceActivationId: 'act-1', shadowActivationId: 'activation-recovery-1', decisionId: 'decision-1' } });

    const notice = await screen.findByTestId('shadow-history-incomplete-act-1');
    expect(notice.textContent).toContain('observation history is incomplete');
    expect(notice.textContent).toContain('Click "Restart observation" below');
    // Evidence cannot be evaluated, so the page must not offer to go live.
    expect(screen.queryByRole('button', { name: 'Confirm live enforcement' })).toBeNull();

    fireEvent.click(screen.getByTestId('restart-shadow-act-1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(ruleCodeDecisionMock).toHaveBeenCalledExactlyOnceWith('act-1', 'recover-to-shadow', expect.objectContaining({
      reasonCode: 'restart_shadow_observation', controlVersion: 1, idempotencyKey: expect.stringMatching(/^recover-to-shadow-/),
    }));
  });

  it('does not point at a restart button the Owner-decision rollout does not render', async () => {
    mount(false);

    const notice = await screen.findByTestId('shadow-history-incomplete-act-1');
    expect(notice.textContent).toContain('observation history is incomplete');
    expect(notice.textContent).not.toContain('Restart observation');
    expect(screen.queryByTestId('restart-shadow-act-1')).toBeNull();
  });

  it('offers no restart while the evidence is merely still being collected', async () => {
    mount(true, {
      status: 'evidence_insufficient',
      failedChecks: [],
      evidenceSnapshot: {
        snapshotDigest: 'sha256:snapshot', safetyGateResults: [],
        shadowSummary: {
          observed: 0, matched: 0, wouldBlock: 0, wouldAllow: 0, requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 0,
          applicableJudgments: 0, triggerRate: 0, unknownRate: 0, firstObservedAt: null, lastObservedAt: null,
        },
      },
    });

    await screen.findByTestId('owner-review-act-1');
    expect(screen.queryByTestId('shadow-history-incomplete-act-1')).toBeNull();
    expect(screen.queryByTestId('restart-shadow-act-1')).toBeNull();
  });

  it('shows a rejected restart as an error and does not report a change', async () => {
    const onChanged = mount(true);
    ruleCodeDecisionMock.mockResolvedValueOnce({ success: false, error: 'Shadow observation restart expected version 1', nextAction: 'Refresh the Owner review; no partial decision was applied.' });

    fireEvent.click(await screen.findByTestId('restart-shadow-act-1'));
    await screen.findByText('Shadow observation restart expected version 1');
    expect(onChanged).not.toHaveBeenCalled();
  });
});
