// @vitest-environment jsdom
/**
 * 5B: the explainable promotion projection must reach the rendered page.
 *
 * The server (core evaluator → Console model → route) now carries
 * `readiness.criteria`; the browser whitelist used to drop unknown fields and
 * the page only rendered `safetyGateResults`. These assertions mount the REAL
 * card and the REAL wire parser, and resolve the REAL English dictionary, so a
 * source-level grep would not be enough to pass.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { validateActivations } from '../../src/ui/utils/validators/activation.js';
import { ActivationFactCard } from '../../src/ui/pages/activation/ActivationPage.js';

const { reviewFixture, fetchRuleCodeOwnerReviewMock, releasePauseMock, proposePromptRevision } = vi.hoisted(() => ({
  proposePromptRevision: vi.fn(),
  releasePauseMock: vi.fn(),
  fetchRuleCodeOwnerReviewMock: vi.fn(),
  reviewFixture: {
    activation: { activationId: 'act-1', artifactId: 'artifact-1', action: 'code_tool_hook_shadow_activate' },
    artifact: { artifactId: 'artifact-1', digest: 'sha256:artifact-1', content: {} },
    readiness: {
      status: 'blocked',
      evaluationId: 'eval-1',
      failedChecks: [{ checkId: 'golden_trace', reasonCode: 'hard_check_failed' }],
      criteria: [
        { criterionId: 'activation_eligibility', kind: 'hard_check', status: 'passed' },
        { criterionId: 'golden_trace', kind: 'hard_check', status: 'failed', reasonCode: 'hard_check_failed' },
        { criterionId: 'bounded_scope', kind: 'hard_check', status: 'not_evaluated' },
        { criterionId: 'shadow_observed', kind: 'evidence', status: 'failed', current: 19, threshold: 20, shortfall: 1 },
      ],
      evidenceSnapshot: {
        snapshotDigest: 'sha256:snapshot',
        shadowSummary: {
          observed: 19, matched: 12, wouldBlock: 2, wouldAllow: 10, requireApproval: 0,
          autoCorrect: 0, errors: 0, neutralControl: 3,
          firstObservedAt: '2026-06-01T10:00:00.000Z', lastObservedAt: '2026-06-02T10:00:00.000Z',
        },
        safetyGateResults: [{ checkId: 'golden_trace', status: 'failed', reasonCode: 'hard_check_failed' }],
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
  releasePauseMock.mockReset();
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
  proposePromptRevision,
  ruleCodeDecision: vi.fn(),
  pauseAllRuleCode: vi.fn(),
  releaseRuleCodePause: releasePauseMock,
}));

// Resolve the REAL English dictionary so the test also proves the copy exists
// and interpolates, not just that a key was passed.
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

afterEach(() => { cleanup(); vi.unstubAllGlobals(); reviewFixture.ownerDecisionEnabled = true; });

function makeRecord(): Record<string, unknown> {
  return {
    activationId: 'act-1',
    artifactId: 'artifact-1',
    principleId: 'principle-1',
    channel: 'code_tool_hook',
    action: 'code_tool_hook_live_activate',
    targetRef: 'impl://rule-1',
    activatedAt: '2026-06-01T10:00:00.000Z',
    status: 'active',
  };
}

describe('ActivationFactCard — promotion criteria (5B)', () => {
  it('renders each criterion, its reason, and the evidence shortfall', async () => {
    // Promotion criteria belong to a Shadow: a running (live) rule has nothing to promote and must
    // not be labelled with inapplicable Shadow items (SPEC-PD-RULE-POLICY-IMPACT-001 R10 §3.2).
    const { container } = render(
      createElement(
        MemoryRouter,
        null,
        createElement(ActivationFactCard, {
          record: { ...makeRecord(), action: 'code_tool_hook_shadow_activate' } as Parameters<typeof ActivationFactCard>[0]['record'],
          lifecycleData: null,
          onDisable: () => undefined,
          disabling: false,
          onChanged: () => undefined,
        }),
      ),
    );

    await screen.findByTestId('activation-check-summary');
    const disclosure = screen.getByText('View runtime evidence').closest('details');
    expect(disclosure?.open).toBe(false);
    fireEvent.click(screen.getByText('View runtime evidence'));
    expect(disclosure?.open).toBe(true);
    const text = container.textContent ?? '';
    expect(text).toContain('Activation Eligibility: Passed');
    expect(text).toContain('Golden Trace Evaluation: Failed · Hard safety check failed');
    expect(text).toContain('Bounded Tool Scope: Not evaluated');
    expect(text).toContain('Shadow samples observed: 19 / 20 · shortfall 1');
  });

  it('hides promotion criteria on a running rule but keeps its failed safety checks visible', async () => {
    // A live rule: the promotion-only items ("not evaluated", the Shadow sample shortfall, the
    // promotion pass/fail summary) are gone, but a FAILED safety check on a running rule is what
    // the Owner most needs to see, so it is still rendered with its reason.
    const { container } = render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: makeRecord(),
      lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged: () => undefined,
    })));
    await screen.findByTestId('activation-live-safety');
    const block = screen.getByTestId('activation-live-safety');
    expect(block.textContent).toContain('This running rule has 1 failed safety check(s):');
    // Same row format as the shadow block: "<check> (<status>) · <reason>".
    expect(block.textContent).toContain('Golden Trace Evaluation (Failed) · Hard safety check failed');
    const text = container.textContent ?? '';
    expect(text).not.toContain('Bounded Tool Scope: Not evaluated');
    expect(text).not.toContain('Shadow samples observed');
    expect(screen.queryByText('Promotion Safety Checks')).toBeNull();
  });

  it('shows no safety block on a running rule whose checks all pass', async () => {
    fetchRuleCodeOwnerReviewMock.mockResolvedValue({
      success: true,
      data: {
        ...reviewFixture,
        readiness: {
          ...reviewFixture.readiness,
          criteria: [{ criterionId: 'activation_eligibility', kind: 'hard_check', status: 'passed' }],
          evidenceSnapshot: {
            ...reviewFixture.readiness.evidenceSnapshot,
            safetyGateResults: [{ checkId: 'activation_eligibility', status: 'passed' }],
          },
        },
      },
    });
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: makeRecord(),
      lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged: () => undefined,
    })));
    // "View runtime evidence" only renders once the owner review has arrived.
    await screen.findByText('View runtime evidence');
    expect(screen.queryByTestId('activation-check-summary')).toBeNull();
    expect(screen.queryByTestId('activation-live-safety')).toBeNull();
  });

  it.each([
    ['exact measured shortfall', 'artifact-1', 19, 1, '19 / 20'],
    ['missing count', 'artifact-1', null, 1, null],
    ['inconsistent shortfall', 'artifact-1', 19, 2, null],
    ['different artifact', 'other-version', 19, 1, null],
    ['criterion conflicts with observed evidence', 'artifact-1', 18, 2, null],
  ] as const)('only surfaces verified pending evidence: %s', async (_case, artifactId, current, shortfall, expected) => {
    fetchRuleCodeOwnerReviewMock.mockResolvedValue({
      success: true,
      data: {
        ...reviewFixture,
        activation: { ...reviewFixture.activation, artifactId },
        readiness: {
          ...reviewFixture.readiness, status: 'evidence_insufficient',
          criteria: [{ criterionId: 'shadow_observed', kind: 'evidence', status: 'failed', current, threshold: 20, shortfall }],
        },
      },
    });
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: { ...makeRecord(), action: 'code_tool_hook_shadow_activate' } as Parameters<typeof ActivationFactCard>[0]['record'],
      lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged: () => undefined,
    })));
    const review = await screen.findByTestId('owner-review-act-1');
    expect(screen.getByText('View runtime evidence').closest('details')?.open).toBe(false);
    const evidence = screen.queryByTestId('activation-owner-evidence-status');
    if (expected !== null) expect(evidence?.textContent).toContain(expected);
    else expect(evidence).toBeNull();
    const required = screen.getByRole('textbox', { name: /why go live/i });
    const confirm = screen.getByRole('button', { name: 'Confirm live enforcement' });
    expect(review.contains(required)).toBe(true);
    expect(review.textContent).toContain('Which actions this rule could affect is not confirmed.');
    expect(confirm.hasAttribute('disabled')).toBe(true);
  });

  it.each([
    ['exact canonical policy', 'artifact-1', { rulePolicy: { version: 2, appliesTo: ['write', 'execute'] } }, 'writing or editing files, running commands'],
    ['turn end is not tool blocking', 'artifact-1', { rulePolicy: { version: 2, appliesTo: ['turn_end'] } }, 'cannot block a tool action'],
    ['exact legacy scope', 'artifact-1', { affectedTools: ['edit'] }, 'from edit'],
    ['different artifact', 'different-artifact', { rulePolicy: { version: 2, appliesTo: ['write'] } }, 'not confirmed'],
    ['mixed v2 and legacy fields', 'artifact-1', { rulePolicy: { version: 2, appliesTo: ['write'] }, affectedTools: ['anything'] }, 'not confirmed'],
    ['v2 with malformed scope', 'artifact-1', { rulePolicy: { version: 2, appliesTo: ['write', 'unknown_scope'] } }, 'not confirmed'],
    ['legacy with malformed scope', 'artifact-1', { affectedTools: ['edit', null] }, 'not confirmed'],
  ] as const)('only describes scope of the exact reviewed version: %s', async (_case, artifactId, content, expected) => {
    fetchRuleCodeOwnerReviewMock.mockResolvedValue({ success: true, data: {
      ...reviewFixture,
      artifact: { ...reviewFixture.artifact, artifactId, content },
    } });
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: { ...makeRecord(), action: 'code_tool_hook_shadow_activate' } as Parameters<typeof ActivationFactCard>[0]['record'],
      lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged: () => undefined,
    })));
    expect((await screen.findByTestId('activation-owner-impact')).textContent).toContain(expected);
  });

  it('removes unavailable decision inputs and keeps emergency stop when decisions are disabled', async () => {
    reviewFixture.ownerDecisionEnabled = false;
    // A running rule: the emergency stop exists only for live records, so this stays a live fixture.
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: makeRecord(),
      lifecycleData: null,
      onDisable: () => undefined,
      disabling: false,
      onChanged: () => undefined,
    })));
    // Wait for the owner review itself (not the loading placeholder, which carries the same test id),
    // so "no textbox" is a statement about the rendered review.
    await screen.findByText('View runtime evidence');
    expect(screen.queryByRole('textbox')).toBeNull();
    const stop = screen.getByRole('button', { name: /emergency/i });
    expect(stop.hasAttribute('disabled')).toBe(false);
    expect(screen.getAllByText('View runtime evidence')).toHaveLength(1);
  });

  it('defers the expensive owner-review fetch until the card intersects the viewport', async () => {
    const observers: Array<{ trigger: () => void; disconnect: ReturnType<typeof vi.fn> }> = [];
    class MockIntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0];
      constructor(callback: IntersectionObserverCallback) {
        observers.push({
          trigger: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
          disconnect: this.disconnect,
        });
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      takeRecords = (): IntersectionObserverEntry[] => [];
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: makeRecord(),
      lifecycleData: null,
      onDisable: () => undefined,
      disabling: false,
      onChanged: () => undefined,
    })));

    expect(fetchRuleCodeOwnerReviewMock).not.toHaveBeenCalled();
    expect(observers).toHaveLength(1);
    observers[0]?.trigger();
    await waitFor(() => expect(fetchRuleCodeOwnerReviewMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('owner-review-act-1')).toBeTruthy();
  });

});

describe('ActivationFactCard — global pause recovery', () => {
  function mountPausedCard(ownerDecisionEnabled: boolean, pageHandlesPause = false) {
    const onChanged = vi.fn();
    fetchRuleCodeOwnerReviewMock.mockResolvedValue({
      success: true,
      data: { ...reviewFixture, ownerDecisionEnabled, globalPause: { pauseId: 'pause-current', status: 'paused', version: 7 } },
    });
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: makeRecord(), lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged, pageHandlesPause,
    })));
    return onChanged;
  }

  const releaseName = 'Release global pause (do not restore rules)';

  it('releases the exact pause and version without restoring a rule', async () => {
    const onChanged = mountPausedCard(true);
    const button = await screen.findByRole('button', { name: releaseName });
    expect(releasePauseMock).not.toHaveBeenCalled();
    fetchRuleCodeOwnerReviewMock.mockResolvedValueOnce({ success: true, data: reviewFixture });
    releasePauseMock.mockResolvedValueOnce({ success: true, data: {} });
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('button', { name: releaseName })).toBeNull());
    expect(releasePauseMock).toHaveBeenCalledExactlyOnceWith('pause-current', expect.objectContaining({
      reasonCode: 'owner_releases_global_latch', expectedVersion: 7, idempotencyKey: expect.stringMatching(/^release-/),
    }));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /emergency deactivate/i })).toBeTruthy();
  });

  it('never lets a lazy rule card bypass the page’s current global pause permissions', async () => {
    mountPausedCard(true, true);
    await screen.findByTestId('owner-review-act-1');
    expect(screen.queryByRole('button', { name: releaseName })).toBeNull();
    expect(releasePauseMock).not.toHaveBeenCalled();
  });

  it('does not present recovery when the server disallows Owner decisions', async () => {
    mountPausedCard(false);
    await screen.findByTestId('owner-review-act-1');
    expect(screen.queryByRole('button', { name: releaseName })).toBeNull();
    expect(releasePauseMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /emergency deactivate/i })).toBeTruthy();
  });

  it('shows a rejected release without recording it as a successful change', async () => {
    const onChanged = mountPausedCard(true);
    releasePauseMock.mockResolvedValueOnce({ success: false, error: 'Pause changed; reload before releasing.' });
    fireEvent.click(await screen.findByRole('button', { name: releaseName }));
    await screen.findByText('Pause changed; reload before releasing.');
    expect(onChanged).not.toHaveBeenCalled();
    expect(fetchRuleCodeOwnerReviewMock).toHaveBeenCalledTimes(1);
  });
});


describe('Activity history names the version, never a shared family headline', () => {
  it('keeps the exact wording across validation, rejects malformed previews and preserves the library link', () => {
    const row = { ...makeRecord(), channel: 'prompt', action: 'prompt_activate', status: 'deactivated',
      reviewedPromptPreview: 'Ask who will read the contract before revising it.' };
    const parse = (data: unknown) => validateActivations({ status: 'ok', activations: [data] })?.activations[0];
    const checked = parse(row);
    expect(checked?.reviewedPromptPreview).toBe(row.reviewedPromptPreview);
    expect(parse({ ...row, reviewedPromptPreview: { text: 'injected' } })?.reviewedPromptPreview).toBeUndefined();
    expect(parse({ ...row, reviewedPromptPreview: 'x'.repeat(2000) })?.reviewedPromptPreview).toBeUndefined();
    expect(parse({ ...row, channel: 'code_tool_hook' })?.reviewedPromptPreview).toBeUndefined();
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: checked, principle: { learnedPrinciple: { status: 'known', text: 'Family title from another version' } },
      lifecycleData: null, onDisable: vi.fn(), disabling: false, onChanged: vi.fn(),
    })));
    const link = screen.getByTestId('principle-link-principle-1');
    expect(link.textContent).toBe(row.reviewedPromptPreview);
    expect(link.getAttribute('href')).toBe('/principles/principle-1');
  });

  it('never presents family wording as a verified version when the digest cannot be confirmed', () => {
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: { ...makeRecord(), channel: 'prompt', action: 'prompt_activate' },
      principle: { learnedPrinciple: { status: 'known', text: 'Old family title' } },
      lifecycleData: null, onDisable: vi.fn(), disabling: false, onChanged: vi.fn(),
    })));
    expect(screen.getByTestId('principle-link-principle-1').textContent).not.toContain('Old family title');
  });
});

describe('Prompt revision receipts remain attached to the activation', () => {
  function mountRevision(payload: Record<string, unknown>) {
    const reload = vi.fn();
    proposePromptRevision.mockReset().mockResolvedValue({
      success: true, data: { ok: true, ...payload },
    });
    render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
      record: { ...makeRecord(), channel: 'prompt', action: 'prompt_activate' },
      lifecycleData: null, onDisable: vi.fn(), disabling: false, onChanged: reload,
    })));
    fireEvent.click(screen.getByTestId('activation-revision-open-act-1'));
    fireEvent.change(screen.getByTestId('activation-revision-input-act-1'), { target: { value: 'Ask before editing.' } });
    fireEvent.click(screen.getByTestId('activation-revision-submit-act-1'));
    return reload;
  }

  it('keeps the difference and opens only the reviewed replacement, not the homepage', async () => {
    const reload = mountRevision({
      approvalId: 'ap-1+new', newArtifactId: 'draft-2', supersededActivationId: 'act-1',
      oldStatement: 'Edit immediately.', newStatement: 'Ask before editing.',
    });
    const link = await screen.findByTestId('activation-revision-goto-approve-act-1');
    expect(link.getAttribute('href')).toBe('/workbench?review=approval%3Aap-1%2Bnew');
    expect(screen.getByText('Ask before editing.')).toBeTruthy();
    expect(screen.queryByText(/ap-1\+new/)).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not claim a duplicate edit was saved or link an unrelated revision', async () => {
    mountRevision({ alreadyPending: true, approvalId: 'other', newArtifactId: 'draft-2', supersededActivationId: 'another-activation' });
    const link = await screen.findByTestId('activation-revision-goto-approve-act-1');
    expect(link.getAttribute('href')).toBe('/workbench');
    expect(screen.getByText(/wording was not saved/)).toBeTruthy();
    expect(screen.getByTestId('revision-unsaved-text').textContent).toBe('Ask before editing.');
    expect(screen.queryByText(/New version saved/)).toBeNull();
  });
});
