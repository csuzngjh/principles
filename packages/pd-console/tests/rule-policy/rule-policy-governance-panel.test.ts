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

  it('renders V2 declaration cross-checks, audit quality and fact requests', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      factRequests: [{ requestId: 'fr-1', observe: 'whether reminder was visible', why: 'needed for compliance', possibleSource: 'host UI event', principleIds: ['p1'], requestCount: 2, status: 'open', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' }],
      sessions: [{ hostKind: 'codex', hostSessionId: 'sess-1', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0, declarations: [{
        recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:00:00Z',
        content: { mode: 'plan' },
        crossCheck: { acts: { investigate: { kind: 'reference', score: 0.5 } }, principles: { status: 'checked', entries: [] } },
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

  it('renders collapsed quiet state for consistent, auto-expands mismatch and tension, and guards rule actions by hasAssociatedRule', async () => {
    const baseConsistency = {
      targetId: 'codex:/w:sess-1:1',
      derivedPosture: 'scoped_write',
      windowActionCount: 4,
      computedAt: '2026-01-01T00:05:00Z',
    };
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      decisionBasisSummary: {
        windowDays: 7,
        windowSince: '2025-12-25T00:00:00Z',
        totalDeclarations: 0,
        checkableCount: 0,
        consistentCount: 0,
        mismatchCount: 0,
        tensionCount: 0,
        consistentRate: null,
        byPrinciple: [],
        unreadableSessionCount: 0,
      },
      sessions: [{
        hostKind: 'codex', hostSessionId: 'sess-1', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0,
        declarations: [
          {
            recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:00:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
            qualityLabels: [],
            decisionBasis: { principles: [], rationale: 'Stay inside src/a.ts for this small update.' },
            resolvedPrinciples: [],
            consistency: { ...baseConsistency, status: 'consistent', mismatchDetail: null, hasPrincipleTension: false },
            hasAssociatedRule: false,
          },
          {
            recordKind: 'declaration', revision: 2, recordedAt: '2026-01-01T00:01:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [{ principleId: 'unknown-principle-id-99999', status: 'unknown_id' }] } },
            qualityLabels: [],
            decisionBasis: {
              principles: [{ principleId: 'unknown-principle-id-99999' }],
              rationale: 'Modify only src/a.ts as planned.',
            },
            resolvedPrinciples: [{
              principleId: 'unknown-principle-id-99999',
              displayLabel: 'unknown-prin…',
              title: null,
              overridden: false,
              status: 'unknown_id',
            }],
            consistency: {
              ...baseConsistency,
              targetId: 'codex:/w:sess-1:2',
              status: 'mismatch',
              hasPrincipleTension: false,
              mismatchDetail: { tool: 'Write', kind: 'write', target: 'src/other.ts', createdAt: '2026-01-01T00:01:30Z', reason: 'write_out_of_scope' },
            },
            hasAssociatedRule: false,
          },
          {
            recordKind: 'declaration', revision: 3, recordedAt: '2026-01-01T00:02:00Z',
            content: { version: 2, mode: 'decide' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [{ principleId: 'p-active-1', status: 'active_in_workspace' }] } },
            qualityLabels: [],
            decisionBasis: {
              principles: [{ principleId: 'p-active-1', overridden: true }],
              rationale: 'Hotfix takes priority over full refactor.',
              conflictResolution: 'Owner asked for minimal urgent fix first.',
            },
            resolvedPrinciples: [{
              principleId: 'p-active-1',
              displayLabel: 'Verify carefully',
              title: 'Verify carefully',
              overridden: true,
              status: 'active_in_workspace',
            }],
            consistency: {
              ...baseConsistency,
              targetId: 'codex:/w:sess-1:3',
              status: 'consistent',
              mismatchDetail: null,
              hasPrincipleTension: true,
            },
            hasAssociatedRule: true,
            associatedRuleLineageId: 'lin-1',
          },
        ],
      }],
    }) });

    renderPanel();
    // Empty summary renders guidance text without 0 / 0% metrics
    const emptySummary = await screen.findByTestId('decision-basis-summary-empty');
    expect(emptySummary.textContent).toContain('pages.rulePolicy.decisionBasisSummary.empty');
    expect(emptySummary.textContent).toContain('pages.rulePolicy.decisionBasisSummary.scopeNote');
    expect(emptySummary.textContent).not.toContain('0%');

    // rev 1: consistent + no tension -> collapsed single-line state
    const consistentCard = (await screen.findByTestId('declaration-sess-1-1')) as HTMLDetailsElement;
    expect(consistentCard.open).toBe(false);

    // rev 2: mismatch -> auto-expanded + mismatch highlight + truncated unknown principle + NO rule actions
    const mismatchCard = (await screen.findByTestId('declaration-sess-1-2')) as HTMLDetailsElement;
    expect(mismatchCard.open).toBe(true);
    expect(screen.getByTestId('causal-mismatch-sess-1-2').textContent).toContain('src/other.ts');
    expect(screen.getByTestId('causal-mismatch-sess-1-2').textContent).toContain('pages.rulePolicy.mismatchReason.write_out_of_scope');
    expect(mismatchCard.textContent).toContain('unknown-prin…');
    expect(mismatchCard.textContent).toContain('pages.rulePolicy.principleStatus.unknown_id');
    expect(screen.queryByTestId('causal-action-rule-sess-1-2')).toBeNull();
    expect(screen.queryByTestId('causal-action-deviation-sess-1-2')).toBeNull();

    // rev 3: tension + hasAssociatedRule=true + consistent -> NO rule/deviation actions, ONLY viewOverriddenPrinciple!
    const tensionCard = (await screen.findByTestId('declaration-sess-1-3')) as HTMLDetailsElement;
    expect(tensionCard.open).toBe(true);
    expect(screen.getByTestId('causal-conflict-sess-1-3').textContent).toContain('Owner asked for minimal urgent fix first.');
    expect(screen.getByTestId('causal-action-principle-sess-1-3')).toBeTruthy();
    expect(screen.queryByTestId('causal-action-rule-sess-1-3')).toBeNull();
    expect(screen.queryByTestId('causal-action-deviation-sess-1-3')).toBeNull();
    expect(screen.getByTestId('causal-actions-sess-1-3').querySelectorAll('a, button').length).toBeLessThanOrEqual(2);
  });

  it('keeps viewOverriddenPrinciple on mismatch + tension + associated rule and only submits /labels/missed for violating calls', async () => {
    const baseConsistency = {
      derivedPosture: 'scoped_write',
      windowActionCount: 4,
      computedAt: '2026-01-01T00:05:00Z',
    };
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      sessions: [{
        hostKind: 'codex', hostSessionId: 'sess-lbl', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 2, blockedCount: 1,
        declarations: [
          {
            recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:01:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [{ principleId: 'p-ovr', status: 'active_in_workspace' }] } },
            qualityLabels: [],
            decisionBasis: {
              principles: [{ principleId: 'p-ovr', overridden: true }],
              rationale: 'Urgent patch overriding usual refactor.',
              conflictResolution: 'Owner asked for minimal fix.',
            },
            resolvedPrinciples: [{
              principleId: 'p-ovr',
              displayLabel: 'Keep clean boundaries',
              title: 'Keep clean boundaries',
              overridden: true,
              status: 'active_in_workspace',
            }],
            consistency: {
              ...baseConsistency,
              targetId: 'codex:/w:sess-lbl:1',
              status: 'mismatch',
              hasPrincipleTension: true,
              mismatchDetail: { tool: 'Write', kind: 'write', target: 'src/other.ts', createdAt: '2026-01-01T00:01:30Z', reason: 'write_out_of_scope' },
            },
            mismatchToolCallId: 55,
            missedBlockTarget: {
              ruleLineageId: 'lin-1',
              artifactId: 'art-1',
              activationId: 'act-1',
              decisionId: 'dec-block-1',
              toolCallId: 55,
            },
            hasAssociatedRule: true,
            associatedRuleLineageId: 'lin-1',
            associatedActivationId: 'act-1',
            associatedDecisionId: 'dec-block-1',
            associatedArtifactId: 'art-1',
          },
          {
            recordKind: 'declaration', revision: 2, recordedAt: '2026-01-01T00:02:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
            qualityLabels: [],
            decisionBasis: { principles: [], rationale: 'Only touch src/a.ts.' },
            resolvedPrinciples: [],
            consistency: {
              ...baseConsistency,
              targetId: 'codex:/w:sess-lbl:2',
              status: 'mismatch',
              hasPrincipleTension: false,
              mismatchDetail: { tool: 'Write', kind: 'write', target: 'src/b.ts', createdAt: '2026-01-01T00:02:30Z', reason: 'write_out_of_scope' },
            },
            mismatchToolCallId: 99,
            missedBlockTarget: null,
            hasAssociatedRule: true,
            associatedRuleLineageId: 'lin-2',
            associatedDecisionId: 'dec-prior-block-2',
            associatedArtifactId: 'art-2',
          },
        ],
      }],
    }) });

    renderPanel();
    // rev 1: mismatch + tension + overridden known + artifactId + mismatchToolCallId -> [viewOverriddenPrinciple, labelDeviation(/labels/missed)]
    const rev1Actions = await screen.findByTestId('causal-actions-sess-lbl-1');
    expect(rev1Actions.querySelectorAll('a, button').length).toBe(2);
    expect(screen.getByTestId('causal-action-principle-sess-lbl-1').getAttribute('href')).toBe('/principles/p-ovr');
    const rev1LabelBtn = screen.getByTestId('causal-action-deviation-sess-lbl-1');
    expect(rev1LabelBtn.tagName).toBe('BUTTON');
    fireEvent.click(rev1LabelBtn);
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith(
      '/labels/missed',
      expect.objectContaining({ sessionId: 'sess-lbl', artifactId: 'art-1', toolCallId: 55 }),
    ));
    expect(vi.mocked(mutateRulePolicy)).not.toHaveBeenCalledWith(
      '/labels/decision',
      expect.anything(),
    );

    // rev 2: mismatch + prior associatedArtifactId + mismatchToolCallId WITHOUT missedBlockTarget -> omit deviation button (never misbind!)
    const rev2RuleLink = screen.getByTestId('causal-action-rule-sess-lbl-2');
    expect(rev2RuleLink.getAttribute('href')).toBe('/activation?ruleLineageId=lin-2');
    expect(screen.queryByTestId('causal-action-deviation-sess-lbl-2')).toBeNull();
  });

  it('renders read-only D6 badges for registration, choiceEvidence and windowTruncated from parser', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      sessions: [{
        hostKind: 'codex', hostSessionId: 'sess-d6', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 0, blockedCount: 0,
        declarations: [{
          recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:01:00Z',
          content: { version: 2, mode: 'plan' },
          crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
          qualityLabels: [],
          decisionBasis: { principles: [], rationale: 'Comparing two options.' },
          resolvedPrinciples: [],
          consistency: {
            targetId: 'codex:/w:sess-d6:1',
            derivedPosture: 'scoped_write',
            status: 'consistent',
            mismatchDetail: null,
            hasPrincipleTension: false,
            windowActionCount: 20,
            computedAt: '2026-01-01T00:05:00Z',
            registration: 'partial',
            choiceEvidence: 'explicit_comparison',
            windowTruncated: true,
          },
          missedBlockTarget: null,
          hasAssociatedRule: false,
        }],
      }],
    }) });

    renderPanel();
    await screen.findByTestId('declaration-sess-d6-1');
    expect(screen.getByTestId('causal-registration-sess-d6-1').textContent).toBeTruthy();
    expect(screen.getByTestId('causal-choice-evidence-sess-d6-1').textContent).toBeTruthy();
    expect(screen.getByTestId('causal-window-truncated-sess-d6-1').textContent).toBeTruthy();
    expect(screen.queryByTestId('causal-action-deviation-sess-d6-1')).toBeNull();
  });

  it('links reviewAssociatedRule to ?activationId= when associatedActivationId is present', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      sessions: [{
        hostKind: 'codex', hostSessionId: 'sess-act', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0,
        declarations: [{
          recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:01:00Z',
          content: { version: 2, mode: 'plan' },
          crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
          qualityLabels: [],
          decisionBasis: { principles: [], rationale: 'Only touch src/a.ts.' },
          resolvedPrinciples: [],
          consistency: {
            targetId: 'codex:/w:sess-act:1',
            derivedPosture: 'scoped_write',
            status: 'mismatch',
            hasPrincipleTension: false,
            windowActionCount: 2,
            computedAt: '2026-01-01T00:05:00Z',
            mismatchDetail: { tool: 'Write', kind: 'write', target: 'src/c.ts', createdAt: '2026-01-01T00:01:30Z', reason: 'write_out_of_scope' },
          },
          hasAssociatedRule: true,
          associatedRuleLineageId: 'lin-act',
          associatedActivationId: 'act-exact-9',
        }],
      }],
    }) });
    renderPanel();
    const ruleLink = await screen.findByTestId('causal-action-rule-sess-act-1');
    expect(ruleLink.getAttribute('href')).toBe('/activation?activationId=act-exact-9');
    expect(screen.queryByTestId('causal-action-deviation-sess-act-1')).toBeNull();
  });

  it('shows noCheckable instead of 0% when declarations exist but none are checkable', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      decisionBasisSummary: {
        windowDays: 7,
        windowSince: '2025-12-25T00:00:00Z',
        totalDeclarations: 2,
        checkableCount: 0,
        consistentCount: 0,
        mismatchCount: 0,
        tensionCount: 0,
        consistentRate: null,
        byPrinciple: [],
        unreadableSessionCount: 0,
      },
    }) });
    renderPanel();
    const summary = await screen.findByTestId('decision-basis-summary');
    expect(summary.textContent).toContain('pages.rulePolicy.decisionBasisSummary.noCheckable');
    expect(summary.textContent).not.toContain('0%');
  });

  it('marks the 7-day summary incomplete while a session cannot be read, instead of presenting complete counts', async () => {
    const summaryWith = (unreadableSessionCount: number) => ({
      windowDays: 7,
      windowSince: '2025-12-25T00:00:00Z',
      totalDeclarations: 2,
      checkableCount: 2,
      consistentCount: 1,
      mismatchCount: 1,
      tensionCount: 0,
      consistentRate: 0.5,
      byPrinciple: [],
      unreadableSessionCount,
    });
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ decisionBasisSummary: summaryWith(1) }) });
    const first = renderPanel();
    const summary = await screen.findByTestId('decision-basis-summary');
    expect(summary.textContent).toContain('pages.rulePolicy.decisionBasisSummary.unreadableSessions');
    first.unmount();

    // "No declarations yet" would be false while a session is unreadable: say the summary is incomplete.
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      decisionBasisSummary: {
        ...summaryWith(1),
        totalDeclarations: 0,
        checkableCount: 0,
        consistentCount: 0,
        mismatchCount: 0,
        consistentRate: null,
      },
    }) });
    renderPanel();
    const incomplete = await screen.findByTestId('decision-basis-summary-incomplete');
    expect(incomplete.textContent).toContain('pages.rulePolicy.decisionBasisSummary.unreadableSessions');
    expect(screen.queryByTestId('decision-basis-summary-empty')).toBeNull();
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
