// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RulePolicyGovernancePanel, useRulePolicyOverview } from '../../src/ui/pages/activation/RulePolicyGovernancePanel.js';
import { fetchRulePolicyOverview, mutateRulePolicy } from '../../src/ui/api.js';

vi.mock('../../src/ui/api.js', () => ({
  fetchRulePolicyOverview: vi.fn(),
  fetchRuleActivitySummary: vi.fn(async () => ({ success: true, data: { generatedAt: '2026-01-01T00:00:00.000Z', windowDays: 7, entries: [], unavailable: [] } })),
  mutateRulePolicy: vi.fn(async () => ({ success: true, data: { ok: true } })),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const enforcement = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };
function overview(patch: Record<string, unknown> = {}) {
  return {
    strictness: { value: 'medium', triggerBudget: 0.25, configured: true, status: 'ok' },
    lineages: [], challengers: [], recentJudgments: [], sessions: [], unavailable: [], ...patch,
  };
}
function MountedGovernancePanel() {
  const read = useRulePolicyOverview(true);
  return React.createElement(RulePolicyGovernancePanel, { read });
}
function renderPanel() {
  return render(React.createElement(MemoryRouter, null, React.createElement(MountedGovernancePanel)));
}

afterEach(() => cleanup());

beforeEach(() => {
  vi.mocked(fetchRulePolicyOverview).mockReset();
  vi.mocked(mutateRulePolicy).mockClear();
  vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview() });
});

describe('RulePolicyGovernancePanel', () => {
  it('renders strictness and honest empty states instead of zero-like evidence', async () => {
    renderPanel();
    expect(await screen.findByTestId('rule-policy-panel')).toBeTruthy();
    expect(screen.getByTestId('strictness-medium')).toBeTruthy();
    expect(screen.getByText('pages.rulePolicy.noLiveRules')).toBeTruthy();
    expect(screen.getByText('pages.rulePolicy.noJudgments')).toBeTruthy();
    expect(screen.getByText('pages.rulePolicy.noSessions')).toBeTruthy();
  });

  it('shows challenger as not live and uses the authoritative comparison fields', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [{
      activationId: 'chal-1', artifactId: 'art-c', ruleLineageId: 'lineage-1', activatedAt: '2026-01-01T00:00:00Z', enforcement,
      trial: { complete: false, applicableJudgments: 7, remainingJudgments: 43, remainingMs: 1000 },
      comparison: { pairedDecisions: 5, unchanged: 4, changed: 1, moreBlocks: 1, fewerBlocks: 0, liveDecisions: 5, challengerDecisions: 5 },
    }] }) });
    renderPanel();
    const card = await screen.findByTestId('challenger-chal-1');
    expect(card.textContent).toContain('pages.rulePolicy.notLiveYet');
    expect(card.textContent).toContain('pages.rulePolicy.comparisonAgree');
    const approve = screen.getByTestId('approve-chal-1');
    expect(approve.hasAttribute('disabled')).toBe(true);
    fireEvent.change(card.querySelector('input')!, { target: { value: 'Owner reviewed the comparison' } });
    expect(approve.hasAttribute('disabled')).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/challenger/chal-1/approve', expect.objectContaining({ note: 'Owner reviewed the comparison' })));
  });

  it('requires an explicit approved target version and note before rollback', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      lineages: [{ ruleLineageId: 'lin-1', ruleId: 'rule-a', artifactId: 'art-current', enforcement, metrics: { status: 'ok' }, versions: [
        { artifactId: 'art-old', versionSequence: 1, ownerApproved: true, activeMode: null },
        { artifactId: 'art-current', versionSequence: 2, ownerApproved: true, activeMode: 'live' },
      ] }],
    }) });
    renderPanel();
    const card = await screen.findByTestId('lineage-lin-1');
    const button = screen.getByTestId('rollback-lin-1');
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByTestId('rollback-version-lin-1'), { target: { value: 'art-old' } });
    fireEvent.change(card.querySelector('input')!, { target: { value: 'Owner wants version 1 restored' } });
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/rollback', expect.objectContaining({ targetArtifactId: 'art-old', currentArtifactId: 'art-current', note: 'Owner wants version 1 restored' })));
  });

  it('requires the Owner to choose the artifact before labeling a missed block', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      lineages: [
        { ruleLineageId: 'lin-1', ruleId: 'rule-a', artifactId: 'art-a', enforcement, metrics: { status: 'ok' }, versions: [] },
        { ruleLineageId: 'lin-2', ruleId: 'rule-b', artifactId: 'art-b', enforcement, metrics: { status: 'ok' }, versions: [] },
      ],
      sessions: [{ hostKind: 'codex', hostSessionId: 'sess-1', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0, declarations: [] }],
    }) });
    renderPanel();
    const session = await screen.findByTestId('session-sess-1');
    const button = Array.from(session.querySelectorAll('button')).find((item) => item.textContent === 'pages.rulePolicy.missedBlock');
    expect(button).toBeTruthy();
    expect(button?.hasAttribute('disabled')).toBe(true);
    fireEvent.change(session.querySelector('input')!, { target: { value: '42' } });
    fireEvent.change(screen.getByTestId('missed-rule-sess-1'), { target: { value: 'art-b' } });
    fireEvent.click(button!);
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/labels/missed', expect.objectContaining({ artifactId: 'art-b', toolCallId: 42, sessionId: 'sess-1' })));
  });

  it('disables strictness writes when config state is unavailable', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ strictness: { value: 'medium', triggerBudget: 0.25, configured: false, status: 'unavailable', unavailableReason: 'bad config' } }) });
    renderPanel();
    expect((await screen.findByTestId('strictness-medium')).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('pages.rulePolicy.strictnessUnavailable')).toBeTruthy();
  });

  it('renders declaration cross-checks, audit quality and fact requests', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      factRequests: [{ requestId: 'fr-1', observe: 'whether reminder was visible', why: 'needed for compliance', possibleSource: 'host UI event', principleIds: ['p1'], requestCount: 2, status: 'open', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' }],
      sessions: [{ hostKind: 'codex', hostSessionId: 'sess-1', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0, declarations: [{
        recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:00:00Z', content: { mode: 'plan' },
        crossCheck: { investigate: { kind: 'reference', score: 0.5 } },
        qualityLabels: [{ ruleLineageId: 'lin-1', label: 'substantive', note: 'specific evidence', actorKind: 'offline_review', createdAt: '2026-01-01T00:00:00Z' }],
      }] }],
    }) });
    renderPanel();
    expect((await screen.findByTestId('fact-request-fr-1')).textContent).toContain('whether reminder was visible');
    const declaration = await screen.findByTestId('declaration-sess-1-1');
    expect(declaration.textContent).toContain('pages.rulePolicy.crossCheckTitle');
    expect(declaration.textContent).toContain('50%');
    expect(declaration.textContent).toContain('pages.rulePolicy.quality.substantive');
    expect(declaration.textContent).toContain('specific evidence');
  });
});

describe('RulePolicyGovernancePanel challenger rule diff (audit E)', () => {
  const ruleDiff = {
    appliesTo: { current: 'write', proposed: 'write' },
    trigger: { current: 'files were modified in this session', proposed: 'files under src/ were modified in this session' },
    obligationActs: { current: 'verify', proposed: 'verify,investigate' },
    freshAfter: { current: 'session', proposed: 'session.lastWriteAt' },
    extraExemptPrefixes: { current: '', proposed: '' },
    scopeEnforce: { current: 'false', proposed: 'false' },
    requireEvidenceCrossCheck: { current: 'false', proposed: 'false' },
    messagesWhy: { current: 'Writes need verification.', proposed: 'Writes need verification.' },
    suggestedEnforcement: { current: 'block / escalate after never / waiver quota 1', proposed: 'block / escalate after never / waiver quota 1' },
  };

  it('renders the old/new rule diff, the change summary and single-sided counts with changed highlighting', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [{
      activationId: 'chal-diff', artifactId: 'art-d', ruleLineageId: 'lineage-1', activatedAt: '2026-01-01T00:00:00Z', enforcement,
      changeSummary: 'Narrow the trigger to src/ and add investigation.',
      ruleDiff,
      trial: { complete: true, reason: 'judgment_budget', applicableJudgments: 50 },
      comparison: { pairedDecisions: 1, unchanged: 0, changed: 1, moreBlocks: 0, fewerBlocks: 1, liveDecisions: 2, challengerDecisions: 1, liveOnly: 1, challengerOnly: 0, liveOnlySamples: [{ hostKind: 'codex', hostSessionId: 's1', toolCallId: 'call-9', conclusion: 'block', decidedAt: '2026-01-01T00:00:00Z' }], challengerOnlySamples: [] },
    }] }) });
    renderPanel();
    const card = await screen.findByTestId('challenger-chal-diff');
    // The i18n mock returns keys only, so the summary line is asserted by its key;
    // the diff VALUES render directly and are asserted verbatim.
    expect(card.textContent).toContain('pages.rulePolicy.ruleDiffChangeSummary');
    expect(card.textContent).toContain('files under src/ were modified in this session');
    expect(card.textContent).toContain('verify,investigate');
    expect(card.textContent).toContain('session.lastWriteAt');
    expect(card.textContent).toContain('pages.rulePolicy.ruleDiffChanged');
    expect(card.textContent).toContain('pages.rulePolicy.comparisonSingleSided');
    expect(card.textContent).toContain('call-9');
  });

  it('still renders a challenger without rule diff data (defensive parse)', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [{
      activationId: 'chal-plain', artifactId: 'art-p', ruleLineageId: 'lineage-2', activatedAt: '2026-01-01T00:00:00Z', enforcement,
      trial: { complete: false, applicableJudgments: 1 },
      comparison: { pairedDecisions: 0, unchanged: 0, changed: 0, moreBlocks: 0, fewerBlocks: 0, liveDecisions: 0, challengerDecisions: 0 },
    }] }) });
    renderPanel();
    expect(await screen.findByTestId('challenger-chal-plain')).toBeTruthy();
  });
});
