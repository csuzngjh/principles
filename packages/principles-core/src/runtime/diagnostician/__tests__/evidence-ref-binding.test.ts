import { describe, expect, it } from 'vitest';
import type { DiagnosticianContextPayload } from '../../context-payload.js';
import {
  collectTrustedEvidenceRefs,
  conversationEvidenceRefs,
  findUnboundEvidenceRefs,
  formatUnboundEvidenceRefErrors,
} from '../evidence-ref-binding.js';

const TASK_ID = 'diagnosis_pain_host_abc';
const REAL_REF = 'owner_message:2026-10-30T13:22:00.000Z';

function makePayload(
  overrides: Partial<DiagnosticianContextPayload> = {},
): DiagnosticianContextPayload {
  return {
    contextId: 'ctx-1',
    contextHash: 'hash-1',
    taskId: TASK_ID,
    workspaceDir: 'D:/workspace',
    sourceRefs: [TASK_ID, 'run-1', REAL_REF, 'signal_collector'],
    diagnosisTarget: {
      reasonSummary: 'Owner correction',
      evidence: [{ sourceRef: REAL_REF, note: 'Owner said the answer was wrong' }],
    },
    conversationWindow: [
      { ts: '2026-10-30T13:22:00.000Z', role: 'user', text: 'why is this wrong?' },
      { ts: '2026-10-30T13:22:05.000Z', role: 'assistant', text: 'I will investigate' },
      { ts: '2026-10-30T13:22:06.000Z', role: 'tool', toolName: 'bash' },
    ],
    ...overrides,
  };
}

function makeOutput(
  evidenceRef = REAL_REF,
  causalRefs: string[] = [REAL_REF],
): Record<string, unknown> {
  return {
    evidence: [{ sourceRef: evidenceRef, note: 'analysis' }],
    causalChain: [{ why: 1, statement: 'surface', evidenceRefs: causalRefs }],
  };
}

describe('evidence reference binding (PRI-1059)', () => {
  it('rejects the Stage A prompt-example references from the incident replay', () => {
    const payload = makePayload();
    const trusted = collectTrustedEvidenceRefs(payload);
    const output = {
      evidence: [{ sourceRef: 'example', note: 'example' }],
      causalChain: [{ why: 1, statement: 'example', evidenceRefs: ['example'] }],
    };

    expect(findUnboundEvidenceRefs(output, trusted)).toEqual([
      { path: 'evidence[0].sourceRef', ref: 'example' },
      { path: 'causalChain[0].evidenceRefs[0]', ref: 'example' },
    ]);
  });

  it('never trusts an ambiguous implicit role/timestamp pair or a guessed prefix', () => {
    const ts = '2026-10-30T13:22:00Z';
    const payload = makePayload({
      sourceRefs: [], diagnosisTarget: { evidence: [] },
      conversationWindow: [
        { role: 'user', ts, text: 'first' },
        { role: 'user', ts, text: 'second' },
        { role: 'assistant', ts, text: 'actual reply' },
      ],
    });
    expect([...collectTrustedEvidenceRefs(payload)]).toEqual([`agent_turn:${ts}`]);
    for (const ref of [`owner_message:${ts}`, `user_message:${ts}`, `agent_turn:missing`]) {
      expect(findUnboundEvidenceRefs(makeOutput(ref, [ref]), collectTrustedEvidenceRefs(payload))).toHaveLength(2);
    }
    expect(findUnboundEvidenceRefs(makeOutput(`agent_turn:${ts}`, [`agent_turn:${ts}`]), collectTrustedEvidenceRefs(payload))).toEqual([]);
  });

  it('accepts refs that are present in the real diagnosis context', () => {
    const payload = makePayload();
    const trusted = collectTrustedEvidenceRefs(payload);

    expect(findUnboundEvidenceRefs(makeOutput(), trusted)).toEqual([]);
  });

  it('accepts owner_correction only when correction evidence exists', () => {
    const withoutCorrection = makePayload();
    const withCorrection = makePayload({
      diagnosisTarget: {
        correctionEvidence: { text: '不要再给错误信息' },
      },
    });

    expect(
      findUnboundEvidenceRefs(
        makeOutput('owner_correction', ['owner_correction']),
        collectTrustedEvidenceRefs(withoutCorrection),
      ),
    ).not.toEqual([]);
    expect(
      findUnboundEvidenceRefs(
        makeOutput('owner_correction', ['owner_correction']),
        collectTrustedEvidenceRefs(withCorrection),
      ),
    ).toEqual([]);
  });

  it('does not trust a reserved owner_correction ref smuggled through pain evidence', () => {
    const payload = makePayload({
      sourceRefs: [TASK_ID, 'owner_correction'],
      diagnosisTarget: {
        evidence: [{ sourceRef: 'owner_correction', note: 'not a real correction' }],
      },
    });

    expect(
      findUnboundEvidenceRefs(
        makeOutput('owner_correction', ['owner_correction']),
        collectTrustedEvidenceRefs(payload),
      ),
    ).not.toEqual([]);
  });

  it('accepts conversation timestamp refs only for the matching role and entry', () => {
    const trusted = collectTrustedEvidenceRefs(makePayload());

    expect(findUnboundEvidenceRefs(makeOutput('owner_message:2026-10-30T13:22:00.000Z'), trusted)).toEqual([]);
    expect(findUnboundEvidenceRefs(makeOutput('agent_turn:2026-10-30T13:22:05.000Z'), trusted)).toEqual([]);
    expect(findUnboundEvidenceRefs(makeOutput('tool_call:2026-10-30T13:22:06.000Z'), trusted)).toEqual([]);
    expect(conversationEvidenceRefs([
      { ts: '2026-10-30T13:22:06.000Z', role: 'tool', toolName: 'bash', toolCallRowId: 7 },
    ])).toEqual(['tool_call:7']);
    expect(conversationEvidenceRefs([
      { ts: '2026-10-30T13:22:06.000Z', role: 'tool', toolName: 'bash' },
    ])).toEqual(['tool_call:2026-10-30T13:22:06.000Z']);
    // A tool entry alone is not a failure witness; that label must come from
    // pain evidence carrying tool_call_failure:<ts>.
    expect(findUnboundEvidenceRefs(makeOutput('tool_call_failure:2026-10-30T13:22:06.000Z'), trusted)).not.toEqual([]);
    expect(findUnboundEvidenceRefs(makeOutput('owner_message:2026-10-30T13:22:05.000Z'), trusted)).not.toEqual([]);
    expect(findUnboundEvidenceRefs(makeOutput('agent_turn:does-not-exist'), trusted)).not.toEqual([]);
  });

  it('reports a machine-greppable error and no error for malformed output', () => {
    const trusted = collectTrustedEvidenceRefs(makePayload());
    const errors = formatUnboundEvidenceRefErrors(
      findUnboundEvidenceRefs(makeOutput('fabricated:ref'), trusted),
    );

    expect(errors[0]).toContain('evidence_ref_unbound');
    expect(errors[0]).toContain('evidence[0].sourceRef');
    expect(findUnboundEvidenceRefs(null, trusted)).toEqual([]);
    expect(findUnboundEvidenceRefs({ evidence: 'not-an-array' }, trusted)).toEqual([]);
  });

  it('binds mode_declaration:<declarationTargetId> only when decisionChainEvidence is declared with a non-empty id', () => {
    const absent = makePayload();
    expect(collectTrustedEvidenceRefs(absent).has('mode_declaration:decl-42')).toBe(false);

    const noDecl = makePayload({
      decisionChainEvidence: {
        decisionEvidenceStatus: 'no_declaration',
        hints: [],
      },
    });
    expect(collectTrustedEvidenceRefs(noDecl).has('mode_declaration:decl-42')).toBe(false);

    const declared = makePayload({
      decisionChainEvidence: {
        decisionEvidenceStatus: 'declared',
        declarationTargetId: ' decl-42 ',
        recordedAt: '2026-10-30T13:20:00.000Z',
        decisionBasis: { principles: [], rationale: 'Proceeded after checking callers.' },
        principleCrossCheck: null,
        postHocConsistency: {
          targetId: 'decl-42',
          derivedPosture: 'none',
          status: 'consistent',
          mismatchDetail: null,
          hasPrincipleTension: false,
          windowActionCount: 0,
          computedAt: '2026-10-30T13:25:00.000Z',
        },
        hints: [],
      },
    });
    const trusted = collectTrustedEvidenceRefs(declared);
    expect(trusted.has('mode_declaration:decl-42')).toBe(true);
    expect(findUnboundEvidenceRefs(makeOutput('mode_declaration:decl-42', ['mode_declaration:decl-42']), trusted)).toEqual([]);
    expect(findUnboundEvidenceRefs(makeOutput('mode_declaration:other', ['mode_declaration:other']), trusted)).not.toEqual([]);
  });
});
