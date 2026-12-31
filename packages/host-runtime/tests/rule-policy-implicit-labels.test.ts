import { describe, expect, it } from 'vitest';
import { deriveImplicitPolicySamples } from '../src/rule-policy-implicit-labels.js';

describe('deriveImplicitPolicySamples (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2)', () => {
  it.each([
    ['go test -list .', false], ['go test -list=.', false], ['pytest --fixtures', false], ['go test ./...', true],
    ['npx tsc --init', false], ['npx tsc --noEmit', true],
    ['pytest --markers', false], ['pytest tests', true],
    ['npx vitest run', true], ['npm test', true], ['npm run lint', true],
    ['echo "npm test"', false], ['cat test', false], ['npx vitest run || true', false],
    ['npm test -- --help', false], ['npx vitest --version', false], ['npx vitest --list', false],
  ])('derives weak implicit_positive only for an observed verification: %s', (command, expected) => {
    for (const tool of ['bash', 'test']) {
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
              { at: '2026-12-30T10:00:10.000Z', kind: 'tool', tool, command: String(command), outcome: 'success' },
            ],
          },
        ],
      });

      expect(samples).toHaveLength(expected ? 1 : 0);
      if (!expected) continue;
      expect(samples[0]?.kind).toBe('implicit_positive');
      expect(samples[0]?.confidence).toBe('weak_implicit');
      expect(samples[0]?.decisionId).toBe('dec-1');
    }
  });

  it('does not rescan a session after its available polarity quota is filled', () => {
    let reads = 0;
    const samples = deriveImplicitPolicySamples({
      decisions: Array.from({length: 100}, (_, i) => ({
        decisionId: `quota-${i}`, hostKind: 'codex', projectWorkspacePath: '/ws', hostSessionId: 'quota',
        decidedAt: '2026-12-30T10:00:00.000Z', exprResult: 'true', conclusion: 'block', advisoryDelivered: false, facts: {},
      })),
      appeals: [],
      timelines: [{hostKind: 'codex', projectWorkspacePath: '/ws', hostSessionId: 'quota', events: [{
        get at() {reads += 1; return '2026-12-30T10:01:00.000Z';},
        kind: 'tool', tool: 'bash', command: 'npm test', outcome: 'success',
      }]}],
      maxSamples: 1,
    });
    expect(samples).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it('derives weak implicit_negative when waiver is filed and rest of session succeeds with zero failures', () => {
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

  it('only infers zero failures when an appealed decision is inside the retained complete suffix', () => {
    const decision = {
      decisionId: 'retained', hostKind: 'openclaw', projectWorkspacePath: '/ws', hostSessionId: 's',
      decidedAt: '2026-12-30T11:00:00.000Z', exprResult: 'true', conclusion: 'block', advisoryDelivered: false, facts: {},
    };
    const appeals = [{hostKind: 'openclaw', projectWorkspacePath: '/ws', hostSessionId: 's',
      appealedAt: '2026-12-30T11:00:10.000Z', reason: 'Not applicable'}];
    const timeline = {hostKind: 'openclaw', projectWorkspacePath: '/ws', hostSessionId: 's',
      events: [{at: '2026-12-30T11:00:20.000Z', kind: 'tool', tool: 'write_file', outcome: 'success'}]};
    const derive = (cutoff: string) => deriveImplicitPolicySamples({decisions: [decision], appeals,
      timelines: [{...timeline, completeAfterMs: Date.parse(cutoff)}]});
    expect(derive('2026-12-30T11:00:00.000Z')).toHaveLength(1);
    expect(derive('2026-12-30T11:00:01.000Z')).toHaveLength(0);
  });

  it('does not derive implicit_negative when subsequent actions fail or have missing outcome', () => {
    const failedSamples = deriveImplicitPolicySamples({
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
            { at: '2026-12-30T12:00:15.000Z', kind: 'tool', tool: 'write_file', outcome: 'success' },
            { at: '2026-12-30T12:00:20.000Z', kind: 'tool', tool: 'bash', outcome: 'failure' },
          ],
        },
      ],
    });
    expect(failedSamples).toHaveLength(0);

    const missingOutcomeSamples = deriveImplicitPolicySamples({
      decisions: [
        {
          decisionId: 'dec-4',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-4',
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
          hostSessionId: 'sess-4',
          reason: 'skipping check',
        },
      ],
      timelines: [
        {
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws',
          hostSessionId: 'sess-4',
          events: [
            { at: '2026-12-30T12:00:20.000Z', kind: 'tool', tool: 'bash' },
          ],
        },
      ],
    });
    expect(missingOutcomeSamples).toHaveLength(0);
  });

  it('compares timezone-offset timestamps numerically and isolates scoped timelines across projects', () => {
    const samples = deriveImplicitPolicySamples({
      decisions: [
        {
          decisionId: 'dec-tz',
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws-a',
          hostSessionId: 'shared-sess',
          // 10:00:00 UTC = 18:00:00+08:00
          decidedAt: '2026-12-30T18:00:00.000+08:00',
          exprResult: 'true',
          conclusion: 'block',
          advisoryDelivered: false,
          facts: {},
        },
      ],
      appeals: [],
      timelines: [
        // Different project with same sessionId must not match
        {
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws-b',
          hostSessionId: 'shared-sess',
          events: [
            { at: '2026-12-30T10:01:00.000Z', kind: 'tool', tool: 'vitest', outcome: 'success' },
          ],
        },
        // Same project with UTC timestamp strictly after +08:00 decision
        {
          hostKind: 'openclaw',
          projectWorkspacePath: '/ws-a',
          hostSessionId: 'shared-sess',
          events: [
            { at: '2026-12-30T10:00:30.000Z', kind: 'tool', tool: 'vitest', outcome: 'success' },
          ],
        },
      ],
    });

    expect(samples).toHaveLength(1);
    expect(samples[0]?.decisionId).toBe('dec-tz');
  });

  it('prefers newest decisions and balances positive/negative quotas', () => {
    const decisions = [
      // 3 older positives
      ...(['p1', 'p2', 'p3'] as const).map((id, idx) => ({
        decisionId: id,
        hostKind: 'openclaw',
        projectWorkspacePath: '/ws',
        hostSessionId: `sess-${id}`,
        decidedAt: `2026-12-30T10:0${idx}:00.000Z`,
        exprResult: 'true',
        conclusion: 'block',
        advisoryDelivered: false,
        facts: {},
      })),
      // 2 negatives
      ...(['n1', 'n2'] as const).map((id, idx) => ({
        decisionId: id,
        hostKind: 'openclaw',
        projectWorkspacePath: '/ws',
        hostSessionId: `sess-${id}`,
        decidedAt: `2026-12-30T11:0${idx}:00.000Z`,
        exprResult: 'true',
        conclusion: 'block',
        advisoryDelivered: false,
        facts: {},
      })),
    ];

    const appeals = (['n1', 'n2'] as const).map((id, idx) => ({
      appealedAt: `2026-12-30T11:0${idx}:05.000Z`,
      hostKind: 'openclaw',
      projectWorkspacePath: '/ws',
      hostSessionId: `sess-${id}`,
      reason: 'ok',
    }));

    const timelines = decisions.map((d) => ({
      hostKind: 'openclaw',
      projectWorkspacePath: '/ws',
      hostSessionId: d.hostSessionId,
      events: [
        {
          at: new Date(Date.parse(d.decidedAt) + 10_000).toISOString(),
          kind: 'tool',
          tool: d.decisionId.startsWith('p') ? 'vitest' : 'write_file',
          outcome: 'success',
        },
      ],
    }));

    const samples = deriveImplicitPolicySamples({
      decisions,
      appeals,
      timelines,
      maxSamples: 4,
    });

    expect(samples).toHaveLength(4);
    expect(samples.filter((s) => s.kind === 'implicit_positive').map((s) => s.decisionId)).toEqual(['p3', 'p2']);
    expect(samples.filter((s) => s.kind === 'implicit_negative').map((s) => s.decisionId)).toEqual(['n2', 'n1']);
  });
});
