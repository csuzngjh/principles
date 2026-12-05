import { describe, expect, it } from 'vitest';
import { buildToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import { computeBehaviorFacts, validateRuleContextV2 } from '@principles/core/runtime';
import type { RuleHostContextRow } from '@principles/core/trajectory-types';
import { assembleBehaviorHistory } from '../src/behavior-history.js';

function makeRow(params: Record<string, unknown>, overrides: Partial<RuleHostContextRow> = {}): RuleHostContextRow {
  return {
    id: 1,
    toolName: 'Bash',
    outcome: 'success',
    paramsJson: JSON.stringify(params),
    ...overrides,
  };
}

const registryResult = buildToolSemanticRegistry([
  { rawToolName: 'Bash', canonicalKind: 'execute' },
  { rawToolName: 'Write', canonicalKind: 'write' },
  { rawToolName: 'apply_patch', canonicalKind: 'write' },
]);
if (!registryResult.ok) throw new Error(registryResult.errors.join('; '));

const options = {
  projectDir: '/work/project',
  toolSemantics: registryResult.registry,
};

describe('assembleBehaviorHistory', () => {
  it('preserves opaque shell commands instead of normalizing them as file paths', () => {
    const command = 'echo docs/../secrets.json';
    const history = assembleBehaviorHistory([makeRow({ command })], false, options);

    expect(history).toMatchObject({
      status: 'available',
      calls: [{ toolName: 'Bash', normalizedPath: command }],
    });
  });

  it.each(['success', 'failure', 'blocked', 'unknown'] as const)('accepts the current RuleToolOutcome contract value %s', (outcome) => {
    // `blocked` is characterized only as part of the current RuleContextV2
    // type contract; this test is not evidence that a production host writer
    // currently emits it.
    const history = assembleBehaviorHistory([makeRow({ command: 'probe' }, { id: 11, outcome })], false, options);

    expect(history).toMatchObject({
      status: 'available',
      calls: [{ sequenceId: 11, outcome }],
    });
  });

  it.each([
    ['at the beginning', [11, 10, 12]],
    ['in the middle', [10, 11, 12]],
    ['at the end', [10, 12, 11]],
  ] as const)('keeps the window available when a Codex live-hook row with unknown outcome is %s', (_label, ids) => {
    // Codex PostToolUse for Bash is text-only: the production writer stores
    // outcome='unknown' (no exit code, no error). That row is legitimate history.
    const rows = ids.map((id) => makeRow(
      { command: `probe-${id}` },
      { id, outcome: id === 11 ? 'unknown' : id === 12 ? 'failure' : 'success' },
    ));
    const history = assembleBehaviorHistory(rows, false, options);

    expect(history.status).toBe('available');
    expect(history.calls.map((call) => [call.sequenceId, call.outcome])).toEqual(
      ids.map((id) => [id, id === 11 ? 'unknown' : id === 12 ? 'failure' : 'success']),
    );
  });

  it('preserves truncation metadata and the unknown outcome when the window contains an unknown row', () => {
    const history = assembleBehaviorHistory([
      makeRow({ command: 'before' }, { id: 10, outcome: 'success' }),
      makeRow({ command: 'unknown-result' }, { id: 11, outcome: 'unknown' }),
    ], true, options);

    expect(history.status).toBe('available');
    expect(history.truncated).toBe(true);
    expect(history.calls.map((call) => call.outcome)).toEqual(['success', 'unknown']);
  });

  it.each(['pending', '', 'SUCCESS'])('still makes the window unavailable, with reason, for an invalid outcome %j', (outcome) => {
    const history = assembleBehaviorHistory([
      makeRow({ command: 'bad' }, { id: 11, outcome }),
    ], false, options);

    expect(history.status).toBe('unavailable');
    expect(history.calls).toEqual([]);
    expect(history.unavailableReason).toBe('row id=11: outcome "' + outcome + '" is not a valid RuleToolOutcome');
  });
  it('copies database row identity into sequenceId without turning it into causal ordering evidence', () => {
    // The assembler preserves the row order supplied by its caller and copies
    // row.id verbatim. These ids are SQLite insertion-row identities only;
    // nothing in the returned record establishes action occurrence order.
    const history = assembleBehaviorHistory([
      makeRow({ command: 'first-visible-row' }, { id: 42 }),
      makeRow({ command: 'second-visible-row' }, { id: 7 }),
    ], false, options);

    expect(history.status).toBe('available');
    expect(history.calls.map((call) => call.sequenceId)).toEqual([42, 7]);
    expect(history.calls.every((call) => !Object.hasOwn(call, 'occurredAt'))).toBe(true);
  });

  it('keeps unavailable facts unknown/null instead of converting missing history to negative evidence', () => {
    const history = assembleBehaviorHistory([
      makeRow({ command: 'before' }, { id: 10, outcome: 'success' }),
      makeRow({ command: 'invalid-result' }, { id: 11, outcome: 'pending' }),
      makeRow({ command: 'after' }, { id: 12, outcome: 'failure' }),
    ], false, options);
    const facts = computeBehaviorFacts(history, 'target.txt', 2);
    const context = { version: 2 as const, history, facts };

    expect(facts).toEqual({
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
    });
    expect(validateRuleContextV2(context).valid).toBe(true);
  });

  it('derives target evidence from the shared action builder instead of treating normalizedPath as identity', () => {
    const history = assembleBehaviorHistory([
      makeRow({ file_path: '/work/project/src/a.ts' }, { id: 1, toolName: 'Write' }),
      makeRow({ command: 'touch src/b.ts' }, { id: 2 }),
      makeRow({ command: 'npm run build' }, { id: 3 }),
      makeRow({ input: '*** Begin Patch\n*** Update File: src/c.ts\n@@\n-a\n+b\n*** End Patch' }, { id: 4, toolName: 'apply_patch' }),
    ], false, options);

    expect(history.status).toBe('available');
    expect(history.calls.map((call) => call.targetEvidence)).toEqual([
      'structured_path',
      'heuristic_path',
      'opaque_command',
      'synthetic_tool_label',
    ]);
    expect(validateRuleContextV2({ version: 2, history, facts: computeBehaviorFacts(history, null, null) }).valid).toBe(true);
  });

  it('marks relational identity distinct only for a proven non-empty different host call id', () => {
    const history = assembleBehaviorHistory([
      makeRow({ file_path: '/work/project/a.ts' }, { id: 1, toolName: 'Write', toolUseId: 'call-1' }),
      makeRow({ file_path: '/work/project/b.ts' }, { id: 2, toolName: 'Write' }),
      makeRow({ file_path: '/work/project/c.ts' }, { id: 3, toolName: 'Write', toolUseId: 'current' }),
    ], false, { ...options, currentToolUseId: 'current' });

    expect(history.calls.map((call) => call.sequenceId)).toEqual([1, 2]);
    expect(history.calls.map((call) => call.callIdentityRelation)).toEqual([
      'distinct_from_current',
      'unproven',
    ]);
    expect(history.calls.every((call) => !Object.hasOwn(call, 'toolUseId'))).toBe(true);
  });
});
