import { describe, expect, it } from 'vitest';
import { deriveImplicitPolicySamples } from '../src/rule-policy-implicit-labels.js';

describe('deriveImplicitPolicySamples (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2)', () => {
  it('derives weak implicit_positive when agent complies without waiver and passes verification', () => {
    const samples = deriveImplicitPolicySamples({
      decisions: [
        {
          decisionId: 'dec-1',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-1',
          decidedAt: '2026-12-30T10:00:00.000Z',
          exprResult: 'true',
          conclusion: 'block',
          advisoryDelivered: false,
          facts: { 'action.tool': 'git_push' },
        },
      ],
      appeals: [],
      timelines: [
        {
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-1',
          events: [
            { at: '2026-12-30T10:00:10.000Z', kind: 'tool', tool: 'vitest', outcome: 'success' },
          ],
        },
      ],
    });

    expect(samples).toHaveLength(1);
    expect(samples[0]?.kind).toBe('implicit_positive');
    expect(samples[0]?.confidence).toBe('weak_implicit');
    expect(samples[0]?.decisionId).toBe('dec-1');
  });

  it('derives weak implicit_negative when waiver is filed and rest of session has zero failures', () => {
    const samples = deriveImplicitPolicySamples({
      decisions: [
        {
          decisionId: 'dec-2',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-2',
          decidedAt: '2026-12-30T11:00:00.000Z',
          exprResult: 'true',
          conclusion: 'block',
          advisoryDelivered: false,
          facts: { 'action.tool': 'write_file' },
        },
      ],
      appeals: [
        {
          appealedAt: '2026-12-30T11:00:05.000Z',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-2',
          reason: 'docs-only edit',
        },
      ],
      timelines: [
        {
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-2',
          events: [
            { at: '2026-12-30T11:00:15.000Z', kind: 'tool', tool: 'write_file', outcome: 'success' },
          ],
        },
      ],
    });

    expect(samples).toHaveLength(1);
    expect(samples[0]?.kind).toBe('implicit_negative');
    expect(samples[0]?.confidence).toBe('weak_implicit');
  });

  it('does not derive implicit_negative when subsequent actions fail after a waiver', () => {
    const samples = deriveImplicitPolicySamples({
      decisions: [
        {
          decisionId: 'dec-3',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-3',
          decidedAt: '2026-12-30T12:00:00.000Z',
          exprResult: 'true',
          conclusion: 'block',
          advisoryDelivered: false,
          facts: {},
        },
      ],
      appeals: [
        {
          appealedAt: '2026-12-30T12:00:02.000Z',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-3',
          reason: 'skipping check',
        },
      ],
      timelines: [
        {
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-3',
          events: [
            { at: '2026-12-30T12:00:20.000Z', kind: 'tool', tool: 'bash', outcome: 'failure' },
          ],
        },
      ],
    });

    expect(samples).toHaveLength(0);
  });
});
