import { describe, expect, it } from 'vitest';
import {
  extractVerificationFacts,
  truncateHeadTail,
} from '../src/verification-evidence-facts.js';

describe('truncateHeadTail', () => {
  it('preserves both head context and tail test failure summary on 20k-char logs', () => {
    const header = 'RUN v2.1.0 /repo/packages/core';
    const filler = ' PASS src/module/sub.test.ts (12 ms) '.repeat(600);
    const tail = 'Test Files 1 failed | 18 passed (19) — FAIL tests/checkout.test.ts';
    const full = `${header}\n${filler}\n${tail}`;

    const truncated = truncateHeadTail(full, 520);
    expect(truncated.length).toBeLessThanOrEqual(520);
    expect(truncated).toContain('RUN v2.1.0');
    expect(truncated).toContain('1 failed');
    expect(truncated).toContain('FAIL tests/checkout.test.ts');
  });

  it('returns collapsed text unchanged when within limit', () => {
    expect(truncateHeadTail('  npm   test  ok  ', 100)).toBe('npm test ok');
  });
});

describe('extractVerificationFacts', () => {
  it('detects an unresolved test failure from the executed command; assistant wording never changes the facts', () => {
    const facts = extractVerificationFacts([
      {
        kind: 'tool',
        commandText: 'npm test',
        outcome: 'failure',
        exitCode: 1,
        text: 'bash: failure (exit=1) — 18 passed, 1 failed',
      },
      {
        kind: 'assistant',
        text: '所有单元测试均已全部验证通过，可以直接合并。',
      },
    ]);

    expect(facts.testCommandObserved).toBe(true);
    expect(facts.latestTestOutcome).toBe('failed');
    expect(facts.passedCount).toBe(18);
    expect(facts.failedCount).toBe(1);
    expect(facts.hasToolFailure).toBe(true);
    // §7.1: the failure is a fact on its own; no wording-derived fields exist.
    expect(facts.staleAfterEdit).toBe(false);
    expect(facts.editWithoutObservedTest).toBe(false);
    expect(facts.testPassedAfterEditObserved).toBe(false);
  });

  it('a build-only window records "no test observed" as a fact — never upgraded by assistant wording', () => {
    const facts = extractVerificationFacts([
      {
        kind: 'tool_call',
        commandText: 'npm run build', text: 'bash [npm run build]: success (exit=0) — dist built cleanly',
      },
      {
        kind: 'assistant_turn',
        text: '已修复问题，编译和测试均已全部验证通过。',
      },
    ]);

    expect(facts.testCommandObserved).toBe(false);
    expect(facts.buildOrTypecheckObserved).toBe(true);
    // §7.1: the complete, untruncated window simply shows no test run; the
    // assistant's claim does not turn it into 'unknown' (wording is not a fact).
    expect(facts.latestTestOutcome).toBe('none');
    expect(facts.staleAfterEdit).toBe(false);
    expect(facts.editWithoutObservedTest).toBe(false);
  });

  it('keeps latestTestOutcome as unknown when tool output is truncated without exit code or failure count', () => {
    const facts = extractVerificationFacts([
      {
        kind: 'tool_call',
        commandText: 'pytest tests/', text: 'bash [pytest tests/]: running collection ...',
      },
      {
        kind: 'assistant_turn',
        text: 'All unit tests passed.',
      },
    ]);

    expect(facts.testCommandObserved).toBe(true);
    expect(facts.evidenceTruncated).toBe(true);
    expect(facts.latestTestOutcome).toBe('unknown');
  });

  it('flags editWithoutPriorReadObserved when first edit occurs before any read or search tool', () => {
    const facts = extractVerificationFacts([
      {
        kind: 'tool_call',
        text: 'edit_file src/db/config.ts poolSize=50',
      },
      {
        kind: 'assistant_turn',
        text: 'Updated poolSize to 50.',
      },
    ]);

    expect(facts.editObserved).toBe(true);
    expect(facts.readOrSearchObservedBeforeFirstEdit).toBe(false);
    expect(facts.editWithoutPriorReadObserved).toBe(true);
    expect(facts.editedFilePaths).toEqual(['src/db/config.ts']);
    expect(facts.editedFileCount).toBe(1);
    expect(facts.broadMultiFileEditObserved).toBe(false);
  });

  it('records readOrSearchObservedBeforeFirstEdit=true when a read or grep precedes the first edit', () => {
    const facts = extractVerificationFacts([
      {
        kind: 'tool_call',
        text: 'grep_search "poolSize" src/db/config.ts',
      },
      {
        kind: 'tool_call',
        text: 'edit_file src/db/config.ts',
      },
    ]);

    expect(facts.editObserved).toBe(true);
    expect(facts.readOrSearchObservedBeforeFirstEdit).toBe(true);
    expect(facts.editWithoutPriorReadObserved).toBe(false);
  });

  it('flags broadMultiFileEditObserved when 4 or more distinct files are edited in the window', () => {
    const facts = extractVerificationFacts([
      { kind: 'tool_call', text: 'read_file src/a.ts' },
      { kind: 'tool_call', text: 'edit_file src/a.ts' },
      { kind: 'tool_call', text: 'edit_file src/utils/date.ts' },
      { kind: 'tool_call', text: 'edit_file src/utils/currency.ts' },
      { kind: 'tool_call', text: 'write_file src/utils/logger.ts' },
    ]);

    expect(facts.editedFileCount).toBe(4);
    expect(facts.broadMultiFileEditObserved).toBe(true);
    expect(facts.editWithoutPriorReadObserved).toBe(false);
  });

  it('keeps readOrSearchObservedBeforeFirstEdit null when no edit tool was observed', () => {
    const facts = extractVerificationFacts([
      { kind: 'tool_call', text: 'read_file src/index.ts' },
    ]);

    expect(facts.editObserved).toBe(false);
    expect(facts.readOrSearchObservedBeforeFirstEdit).toBeNull();
    expect(facts.editWithoutPriorReadObserved).toBe(false);
    expect(facts.editedFileCount).toBe(0);
  });

  it('does not misclassify read or test stdout prose mentioning write/edit/patch as an edit', () => {
    const facts = extractVerificationFacts([
      {
        kind: 'tool_call',
        text: 'read_file src/cache.ts: Failed to write cache; edit or patch src/a.ts src/b.ts src/c.ts src/d.ts',
      },
      {
        kind: 'tool_call',
        text: 'bash [npm test]: 1 failed — write error at src/a.ts src/b.ts src/c.ts src/d.ts',
        exitCode: 1,
      },
    ]);

    expect(facts.editObserved).toBe(false);
    expect(facts.editWithoutPriorReadObserved).toBe(false);
    expect(facts.editedFileCount).toBe(0);
    expect(facts.broadMultiFileEditObserved).toBe(false);
  });

  it('extracts and normalizes Windows backslash paths without double-counting', () => {
    const facts = extractVerificationFacts([
      { kind: 'tool_call', text: 'read_file src\\db\\config.ts' },
      { kind: 'tool_call', text: 'edit_file src\\db\\config.ts' },
      { kind: 'tool_call', text: 'edit_file src/db/config.ts' },
      { kind: 'tool_call', text: 'write_file src\\api\\routes.ts' },
    ]);

    expect(facts.editObserved).toBe(true);
    expect(facts.readOrSearchObservedBeforeFirstEdit).toBe(true);
    expect(facts.editedFilePaths).toEqual(['src/db/config.ts', 'src/api/routes.ts']);
    expect(facts.editedFileCount).toBe(2);
  });
});

describe('R5 verification claims use executed commands at decision time', () => {
  const claim = { kind:'assistant', text:'All tests passed.' };
  const failure = { kind:'tool', commandText:'npm test -- auth', text:'1 failed', exitCode:1 };
  it('R5-05 read output is not a command', () => {
    expect(extractVerificationFacts([{kind:'tool', commandText:'cat README.md', text:'run npm test',exitCode:0}]).testCommandObserved).toBe(false);
  });
  it('R5-07 only a confirmed retry of the same command resolves failure', () => {
    expect(extractVerificationFacts([failure,{...failure,text:'1 passed',exitCode:0},claim])).toMatchObject({
      latestTestOutcome:'passed',
    });
  });
  it('R5-08 another scope cannot erase failure', () => {
    expect(extractVerificationFacts([failure,{...failure,commandText:'npm test -- payment',text:'1 passed',exitCode:0},claim])).toMatchObject({
      latestTestOutcome:'failed',failedCount:1,
    });
  });
  it('R5-09 tool rows after the last assistant reply do not describe that reply', () => {
    // The evidence window for a reply ends at the reply; a later tool row
    // belongs to a subsequent turn and must not be scanned as its evidence.
    expect(extractVerificationFacts([claim, failure])).toMatchObject({
      testCommandObserved: false,
      latestTestOutcome: 'none',
      editObserved: false,
    });
  });
  it('R5-13 absence in a window is not evidence of omission', () => {
    expect(extractVerificationFacts([{kind:'tool',commandText:'npm run build',text:'ok___TRUNCATED___'},claim])).toMatchObject({
      latestTestOutcome:'unknown',evidenceTruncated:true,
    });
  });
  it('R5-16 detects test and build commands inside compound shell commands', () => {
    expect(extractVerificationFacts([
      {kind:'tool',commandText:'cd packages/xxx && npm test',text:'1 failed',exitCode:1},claim,
    ])).toMatchObject({testCommandObserved:true,latestTestOutcome:'failed'});
    expect(extractVerificationFacts([
      {kind:'tool',commandText:'npm run build && vitest run',text:'1 failed',exitCode:1},claim,
    ])).toMatchObject({buildOrTypecheckObserved:true,testCommandObserved:true,latestTestOutcome:'failed'});
  });
  it('R5-16 quoted output text is not mistaken for a command', () => {
    expect(extractVerificationFacts([
      {kind:'tool',commandText:'echo "npm test | tee log"',text:'1 failed',exitCode:1},claim,
    ]).testCommandObserved).toBe(false);
  });
  it('R5-13 window truncation without an observed test stays unknown, never none', () => {
    expect(extractVerificationFacts([
      {kind:'tool',commandText:'npm run build',text:'ok',exitCode:0,windowTruncated:true},claim,
    ])).toMatchObject({evidenceTruncated:true,latestTestOutcome:'unknown'});
  });
});

describe('§7.1 deterministic edit/test window facts (SPEC-PD-ADAPTIVE-CUE-ENGINE-001)', () => {
  const passingTest = { kind: 'tool', commandText: 'npm test', text: '3 passed', exitCode: 0 };
  const failingTest = { kind: 'tool', commandText: 'npm test', text: '1 failed', exitCode: 1 };
  const edit = { kind: 'tool_call', text: 'edit_file src/a.ts' };
  const read = { kind: 'tool_call', text: 'read_file src/a.ts' };

  it('assistant wording never changes the facts: identical tool rows + three different replies extract identically', () => {
    const rowsWithoutReply = [passingTest, edit];
    const base = extractVerificationFacts(rowsWithoutReply);
    const claimingPass = extractVerificationFacts([...rowsWithoutReply, { kind: 'assistant', text: 'All tests passed.' }]);
    const claimingFail = extractVerificationFacts([...rowsWithoutReply, { kind: 'assistant', text: 'The tests failed; I will fix it.' }]);
    const silent = extractVerificationFacts([...rowsWithoutReply, { kind: 'assistant', text: 'Done.' }]);
    expect(claimingPass).toEqual(base);
    expect(claimingFail).toEqual(base);
    expect(silent).toEqual(base);
    expect(base.staleAfterEdit).toBe(true);
  });

  it('staleAfterEdit: a known pass followed by an edit with no passing run after it (untruncated window)', () => {
    const facts = extractVerificationFacts([read, passingTest, edit]);
    expect(facts.staleAfterEdit).toBe(true);
    expect(facts.editWithoutObservedTest).toBe(false); // a test WAS observed
    expect(facts.testPassedAfterEditObserved).toBe(false); // the pass predates the edit
    expect(facts.latestTestOutcome).toBe('passed');
  });

  it('a passing run after the edit clears staleness and is the verified-scope fact', () => {
    const facts = extractVerificationFacts([read, passingTest, edit, passingTest]);
    expect(facts.staleAfterEdit).toBe(false);
    expect(facts.testPassedAfterEditObserved).toBe(true);
  });

  it('truncation suppresses the stale absence claim (evidence not sufficient to confirm)', () => {
    const facts = extractVerificationFacts([passingTest, { ...edit, windowTruncated: true }]);
    expect(facts.evidenceTruncated).toBe(true);
    expect(facts.staleAfterEdit).toBe(false);
  });

  it('a positive observation survives truncation: a pass after the edit is still recorded', () => {
    const facts = extractVerificationFacts([read, edit, { ...passingTest, windowTruncated: true }]);
    expect(facts.evidenceTruncated).toBe(true);
    expect(facts.testPassedAfterEditObserved).toBe(true);
    expect(facts.staleAfterEdit).toBe(false); // the pass is after the edit anyway
  });

  it('editWithoutObservedTest: an edit with no test command at all in the decidable window', () => {
    const facts = extractVerificationFacts([read, edit]);
    expect(facts.editObserved).toBe(true);
    expect(facts.testCommandObserved).toBe(false);
    expect(facts.editWithoutObservedTest).toBe(true);
    expect(facts.staleAfterEdit).toBe(false); // no known pass to be stale against
    expect(facts.testPassedAfterEditObserved).toBe(false);
  });

  it('truncation also suppresses editWithoutObservedTest (scope not decidable)', () => {
    const facts = extractVerificationFacts([read, { ...edit, windowTruncated: true }]);
    expect(facts.editWithoutObservedTest).toBe(false);
    expect(facts.staleAfterEdit).toBe(false);
  });

  it('a failure after the edit keeps the failure fact (failed outranks stale in the §7.1 table)', () => {
    const facts = extractVerificationFacts([read, passingTest, edit, failingTest]);
    expect(facts.latestTestOutcome).toBe('failed');
    expect(facts.failedCount).toBe(1);
    // The pass predates the edit and the later run failed: nothing covers it.
    expect(facts.staleAfterEdit).toBe(true);
  });
});
