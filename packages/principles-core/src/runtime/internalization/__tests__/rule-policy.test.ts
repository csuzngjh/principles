/**
 * Policy_Validator examples (Requirement 11; design.md §10): one full valid
 * policy (the "large change" mode), one typical rejection per rule with its
 * error path, the word lists, and the pure helpers.
 */
import { describe, it, expect } from 'vitest';
import { evaluateExpression } from '../rule-policy/rule-expression.js';
import {
  WHY_APPROVAL_PHRASES,
  WHY_COMMAND_FRAGMENTS,
  effectiveExemptPrefixes,
  exemptPrefixViolations,
  foldPolicyPrefixes,
  referencedFactIds,
  validateRulePolicyV2,
  whyViolations,
  type RulePolicyV2,
} from '../rule-policy/rule-policy.js';
import type { Draft, DraftCase } from './helpers/rule-policy-draft.js';

function validInput(): Draft {
  return {
    version: 2,
    principleId: 'P-5',
    appliesTo: ['write'],
    trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
    obligation: {
      label: 'Large change',
      acts: ['investigate', 'scope'],
      customChecks: [{ id: 'callers_checked', act: 'investigate', question: 'Which callers did you look at?' }],
      freshAfter: 'session',
      scope: { enforce: true },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
    extraExemptPrefixes: ['docs/'],
    messages: { why: 'Large edits need a look at the surroundings first.' },
    tests: [
      { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'session.writeTargets': 4 }, expect: 'trigger' },
      { id: 'pos-1', origin: 'positive', description: 'exactly three files', facts: { 'session.writeTargets': 3 }, expect: 'trigger' },
      { id: 'pos-2', origin: 'positive', description: 'many files', facts: { 'session.writeTargets': 10 }, expect: 'trigger' },
      { id: 'neg-1', origin: 'negative', description: 'two files', facts: { 'session.writeTargets': 2 }, expect: 'no_trigger' },
      { id: 'neg-2', origin: 'negative', description: 'no files', facts: { 'session.writeTargets': 0 }, expect: 'no_trigger' },
    ],
  };
}

function tc(root: Draft, index: number): DraftCase {
  const [found] = root.tests.slice(index, index + 1);
  if (found === undefined) throw new Error(`no case ${index}`);
  return found;
}

function chk(root: Draft): Draft['obligation']['customChecks'][number] {
  const [found] = root.obligation.customChecks;
  if (found === undefined) throw new Error('no custom check');
  return found;
}

function accepted(input: unknown): RulePolicyV2 {
  const result = validateRulePolicyV2(input);
  if (!result.ok) throw new Error(`expected acceptance: ${JSON.stringify(result.errors)}`);
  return result.policy;
}

function rejectedPaths(input: unknown): string[] {
  const result = validateRulePolicyV2(input);
  if (result.ok) throw new Error('expected rejection');
  return result.errors.map((error) => error.path);
}

/** Edit a deep copy of the valid input. */
function edit(change: (root: Draft) => void): unknown {
  const root = structuredClone(validInput());
  change(root);
  return root;
}

describe('validateRulePolicyV2: acceptance', () => {
  it('accepts the full valid example and returns an equal fresh copy', () => {
    const input = validInput();
    const policy = accepted(input);
    expect(policy).toEqual(input);
    expect(policy).not.toBe(input);
  });

  it('accepts a time fact as freshAfter', () => {
    expect(accepted(edit((r) => { r.obligation.freshAfter = 'session.lastWriteAt'; })).obligation.freshAfter).toBe('session.lastWriteAt');
  });

  it('accepts unknown markers, history rows and time strings in case facts', () => {
    const input = edit((r) => {
      tc(r, 0).facts = {
        'session.writeTargets': 4,
        'session.lastWriteAt': '2026-12-05T10:00:00Z',
        'action.targets': { unknown: true, reason: 'not_collected' },
        history: [{ kind: 'write', tool: 'Edit', outcome: 'success', commandClasses: [], targets: ['src/a.ts'] }],
        'action.commandClasses': ['vcs_commit'],
      };
    });
    expect(validateRulePolicyV2(input).ok).toBe(true);
  });
});

describe('validateRulePolicyV2: rejections point at the field', () => {
  const cases: readonly [string, (r: Draft) => void, string][] = [
    ['version 1', (r) => { r.version = 1; }, 'version'],
    ['missing principleId', (r) => { Reflect.deleteProperty(r, 'principleId'); }, 'principleId'],
    ['empty principleId', (r) => { r.principleId = ''; }, 'principleId'],
    ['unknown top-level field', (r) => { r.extra = 1; }, 'extra'],
    ['unknown nested field', (r) => { r.obligation.extra = 1; }, 'obligation.extra'],
    ['empty appliesTo', (r) => { r.appliesTo = []; }, 'appliesTo'],
    ['duplicate appliesTo', (r) => { r.appliesTo = ['write', 'write']; }, 'appliesTo'],
    ['unsupported appliesTo kind', (r) => { r.appliesTo = ['read']; }, 'appliesTo[0]'],
    ['trigger not a bool expression', (r) => { r.trigger = { const: 5 }; }, 'trigger'],
    ['trigger names an unknown fact', (r) => { r.trigger = { fact: 'no.such' }; }, 'trigger'],
    ['missing trigger', (r) => { Reflect.deleteProperty(r, 'trigger'); }, 'trigger'],
    ['empty label', (r) => { r.obligation.label = ''; }, 'obligation.label'],
    ['label too long', (r) => { r.obligation.label = 'x'.repeat(41); }, 'obligation.label'],
    ['empty acts', (r) => { r.obligation.acts = []; r.obligation.customChecks = []; r.obligation.scope.enforce = false; }, 'obligation.acts'],
    ['duplicate acts', (r) => { r.obligation.acts = ['scope', 'scope']; }, 'obligation.acts'],
    ['act outside the registry', (r) => { r.obligation.acts = ['scope', 'dance']; }, 'obligation.acts[1]'],
    ['four custom checks', (r) => {
      r.obligation.customChecks = ['a', 'b', 'c', 'd'].map((id) => ({ id, act: 'scope', question: 'q?' }));
    }, 'obligation.customChecks'],
    ['custom check on an act not required', (r) => { chk(r).act = 'verify'; }, 'obligation.customChecks[0].act'],
    ['custom check id duplicated', (r) => {
      r.obligation.customChecks.push({ ...chk(r) });
    }, 'obligation.customChecks[1].id'],
    ['custom check id with capitals', (r) => { chk(r).id = 'Bad'; }, 'obligation.customChecks[0].id'],
    ['custom question with backtick', (r) => { chk(r).question = 'run `ls`?'; }, 'obligation.customChecks[0].question'],
    ['custom question empty', (r) => { chk(r).question = ''; }, 'obligation.customChecks[0].question'],
    ['freshAfter not a time fact', (r) => { r.obligation.freshAfter = 'session.writeTargets'; }, 'obligation.freshAfter'],
    ['freshAfter not a fact', (r) => { r.obligation.freshAfter = 'toString'; }, 'obligation.freshAfter'],
    ['scope.enforce without scope act', (r) => { r.obligation.acts = ['investigate']; r.obligation.customChecks = []; }, 'obligation.scope.enforce'],
    ['scope.enforce not boolean', (r) => { Reflect.set(r.obligation.scope, 'enforce', 'yes'); }, 'obligation.scope.enforce'],
    ['cross-check without investigate or verify', (r) => {
      r.obligation.acts = ['scope']; r.obligation.customChecks = []; r.obligation.requireEvidenceCrossCheck = true;
    }, 'obligation.requireEvidenceCrossCheck'],
    ['start outside the list', (r) => { r.suggestedEnforcement.start = 'panic'; }, 'suggestedEnforcement.start'],
    ['escalate 0', (r) => { r.suggestedEnforcement.escalateAfterReminders = 0; }, 'suggestedEnforcement.escalateAfterReminders'],
    ['escalate 6', (r) => { r.suggestedEnforcement.escalateAfterReminders = 6; }, 'suggestedEnforcement.escalateAfterReminders'],
    ['escalate 1.5', (r) => { r.suggestedEnforcement.escalateAfterReminders = 1.5; }, 'suggestedEnforcement.escalateAfterReminders'],
    ['escalate NaN', (r) => { r.suggestedEnforcement.escalateAfterReminders = Number.NaN; }, 'suggestedEnforcement.escalateAfterReminders'],
    ['waiverQuota 4', (r) => { r.suggestedEnforcement.waiverQuota = 4; }, 'suggestedEnforcement.waiverQuota'],
    ['waiverQuota -1', (r) => { r.suggestedEnforcement.waiverQuota = -1; }, 'suggestedEnforcement.waiverQuota'],
    ['waiverQuota Infinity', (r) => { r.suggestedEnforcement.waiverQuota = Number.POSITIVE_INFINITY; }, 'suggestedEnforcement.waiverQuota'],
    ['eleven exempt prefixes', (r) => { r.extraExemptPrefixes = Array.from({ length: 11 }, (_, i) => `d${i}/`); }, 'extraExemptPrefixes'],
    ['absolute exempt prefix', (r) => { r.extraExemptPrefixes = ['/etc']; }, 'extraExemptPrefixes[0]'],
    ['empty exempt prefix', (r) => { r.extraExemptPrefixes = ['']; }, 'extraExemptPrefixes[0]'],
    ['why empty', (r) => { r.messages.why = ''; }, 'messages.why'],
    ['why too long', (r) => { r.messages.why = 'x'.repeat(301); }, 'messages.why'],
    ['why with a command', (r) => { r.messages.why = 'Then run git push.'; }, 'messages.why'],
    ['no source case', (r) => { r.tests = r.tests.filter((t) => t.origin !== 'source'); }, 'tests'],
    ['one positive case', (r) => { r.tests = r.tests.filter((t) => t.id !== 'pos-2'); }, 'tests'],
    ['one negative case', (r) => { r.tests = r.tests.filter((t) => t.id !== 'neg-2'); }, 'tests'],
    ['thirty-one cases', (r) => {
      r.tests = Array.from({ length: 31 }, (_, i) => ({ ...tc(r, i % 5), id: `c${i}` }));
    }, 'tests'],
    ['duplicate case id', (r) => { tc(r, 1).id = 'source-1'; }, 'tests[1].id'],
    ['case id with capitals', (r) => { tc(r, 0).id = 'Source'; }, 'tests[0].id'],
    ['case expect disagrees with origin', (r) => { tc(r, 3).expect = 'trigger'; }, 'tests[3].expect'],
    ['case origin unknown', (r) => { tc(r, 0).origin = 'other'; }, 'tests[0].origin'],
    ['case description empty', (r) => { tc(r, 0).description = ''; }, 'tests[0].description'],
    ['case fact not in the catalog', (r) => { tc(r, 0).facts.nope = 1; }, 'tests[0].facts.nope'],
    ['case fact of the wrong type', (r) => { tc(r, 0).facts['session.writeTargets'] = '4'; }, 'tests[0].facts.session.writeTargets'],
    ['case text fact outside its enum', (r) => { tc(r, 0).facts['action.kind'] = 'zzz'; }, 'tests[0].facts.action.kind'],
    ['case textlist element outside its enum', (r) => { tc(r, 0).facts['action.commandClasses'] = ['zzz']; }, 'tests[0].facts.action.commandClasses[0]'],
    ['case time fact unparseable', (r) => { tc(r, 0).facts['session.lastWriteAt'] = 'soon'; }, 'tests[0].facts.session.lastWriteAt'],
    ['case history row malformed', (r) => { tc(r, 0).facts.history = [{ kind: 'write' }]; }, 'tests[0].facts.history[0]'],
    ['case unknown marker without reason', (r) => { tc(r, 0).facts['action.targets'] = { unknown: true }; }, 'tests[0].facts.action.targets'],
  ];

  it.each(cases)('%s', (_label, change, pathPrefix) => {
    const paths = rejectedPaths(edit(change));
    expect(paths.some((path) => path === pathPrefix || path.startsWith(pathPrefix))).toBe(true);
  });

  it('rejects non-objects at the root', () => {
    for (const value of [null, undefined, 3, 'x', [], true]) expect(rejectedPaths(value)).toEqual(['$']);
  });

  it('rejects prototype-pollution keys at every layer', () => {
    const layers: readonly [string, (r: Draft) => void][] = [
      ['root', (r) => Object.defineProperty(r, '__proto__', { value: {}, enumerable: true })],
      ['obligation', (r) => Object.defineProperty(r.obligation, 'constructor', { value: 1, enumerable: true })],
      ['check', (r) => Object.defineProperty(chk(r), 'prototype', { value: 1, enumerable: true })],
      ['case', (r) => Object.defineProperty(tc(r, 0), '__proto__', { value: 1, enumerable: true })],
      ['case facts', (r) => Object.defineProperty(tc(r, 0).facts, '__proto__', { value: 1, enumerable: true })],
      ['marker', (r) => { tc(r, 0).facts['action.targets'] = JSON.parse('{"unknown":true,"reason":"x","__proto__":1}'); }],
    ];
    for (const [, change] of layers) {
      const result = validateRulePolicyV2(edit(change));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.some((error) => error.message === 'forbidden key')).toBe(true);
    }
  });

  it('collects every error, not only the first', () => {
    const paths = rejectedPaths(edit((r) => {
      r.version = 3;
      r.appliesTo = [];
      r.messages.why = '';
      r.suggestedEnforcement.waiverQuota = 9;
    }));
    expect(paths).toEqual(expect.arrayContaining(['version', 'appliesTo', 'messages.why', 'suggestedEnforcement.waiverQuota']));
  });

  it('keeps expression error paths under trigger', () => {
    const paths = rejectedPaths(edit((r) => { r.trigger = { and: [{ const: true }, { fact: 'no.such' }] }; }));
    expect(paths.some((path) => path.startsWith('trigger.and[1]'))).toBe(true);
  });
});

describe('escalateAfterReminders', () => {
  it('is allowed only when start is remind', () => {
    for (const start of ['observe', 'block']) {
      const paths = rejectedPaths(edit((r) => { r.suggestedEnforcement.start = start; r.suggestedEnforcement.escalateAfterReminders = 2; }));
      expect(paths).toContain('suggestedEnforcement.escalateAfterReminders');
      expect(validateRulePolicyV2(edit((r) => { r.suggestedEnforcement.start = start; r.suggestedEnforcement.escalateAfterReminders = null; })).ok).toBe(true);
    }
    for (const n of [1, 5, null]) {
      expect(validateRulePolicyV2(edit((r) => { r.suggestedEnforcement.escalateAfterReminders = n; })).ok).toBe(true);
    }
  });
});

describe('messages.why word lists', () => {
  it('rejects every approval phrase, in any case', () => {
    for (const phrase of WHY_APPROVAL_PHRASES) {
      expect(whyViolations(`Note: ${phrase.toUpperCase()}.`)).toContain('must not claim approval or authorization');
    }
  });

  it('rejects every command fragment and a leading "pd "', () => {
    for (const fragment of WHY_COMMAND_FRAGMENTS) {
      expect(whyViolations(`Then ${fragment.toUpperCase()}x`)).toContain('must not contain a command');
    }
    expect(whyViolations('pd mode declare first')).toContain('must not contain a command');
    expect(whyViolations('PD list things')).toContain('must not contain a command');
  });

  it('does not flag fragments inside ordinary words', () => {
    expect(whyViolations('Perform a form review of each digit.')).toEqual([]);
    expect(whyViolations('Check the PD docs and the plan.')).toEqual([]);
  });

  it('rejects backticks, line breaks and absolute paths', () => {
    expect(whyViolations('a `b`')).toContain('must not contain backticks');
    expect(whyViolations('a\nb')).toContain('must not contain line breaks');
    expect(whyViolations('see C:\\Users\\x')).toContain('must not contain an absolute path');
    expect(whyViolations('see /etc/passwd now')).toContain('must not contain an absolute path');
    expect(whyViolations('read and/or write')).toEqual([]);
  });
});

describe('extraExemptPrefixes rules', () => {
  it('names the reason for each bad prefix', () => {
    expect(exemptPrefixViolations('')).toEqual(['must not be empty']);
    expect(exemptPrefixViolations('   ')).toEqual(['must not be empty']);
    expect(exemptPrefixViolations('/a')).toHaveLength(1);
    expect(exemptPrefixViolations('\\a')).toHaveLength(1);
    expect(exemptPrefixViolations('C:/a')).toHaveLength(1);
    expect(exemptPrefixViolations('a/../b')).toHaveLength(1);
    expect(exemptPrefixViolations('a\\..\\b')).toHaveLength(1);
    for (const bad of ['a*', 'a?', 'a[1]', 'a{b}']) expect(exemptPrefixViolations(bad)).toHaveLength(1);
    expect(exemptPrefixViolations('docs/')).toEqual([]);
    expect(exemptPrefixViolations('a..b/')).toEqual([]);
    expect(exemptPrefixViolations('MEMORY.md')).toEqual([]);
  });
});

describe('policy helpers', () => {
  it('referencedFactIds covers trigger facts, known, history and a time freshAfter', () => {
    const policy = accepted(edit((r) => {
      r.trigger = {
        and: [
          { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
          { known: 'designGate.resolution' },
          { cmp: '>', left: { countHistory: { kind: ['write'] }, window: 5 }, right: { const: 1 } },
          { anyUnder: { fact: 'action.targets' }, prefixes: ['src'] },
        ],
      };
      r.obligation.freshAfter = 'session.lastWriteAt';
    }));
    expect([...referencedFactIds(policy)].sort()).toEqual(
      ['action.targets', 'designGate.resolution', 'history', 'session.lastWriteAt', 'session.writeTargets'],
    );
    expect([...referencedFactIds(accepted(validInput()))]).toEqual(['session.writeTargets']);
  });

  it('effectiveExemptPrefixes merges, de-duplicates and sorts the three sources', () => {
    const policy = accepted(edit((r) => { r.extraExemptPrefixes = ['docs/', 'b/', 'x/']; }));
    expect(effectiveExemptPrefixes(policy, { builtin: ['x/', 'a/'], hostDefault: ['docs/', 'm.md'] })).toEqual(['a/', 'b/', 'docs/', 'm.md', 'x/']);
  });

  it('foldPolicyPrefixes lowercases trigger and exempt prefixes only on win32', () => {
    const policy = accepted(edit((r) => {
      r.trigger = {
        or: [
          { anyUnder: { fact: 'action.targets' }, prefixes: ['Src/Core'] },
          { allUnder: { fact: 'action.targets' }, prefixes: ['DOCS'] },
          { cmp: '>', left: { countHistory: { under: ['Lib/'] }, window: 3 }, right: { const: 0 } },
        ],
      };
      r.extraExemptPrefixes = ['Docs/', 'MEMORY.md'];
    }));
    expect(foldPolicyPrefixes(policy, 'linux')).toBe(policy);
    const folded = foldPolicyPrefixes(policy, 'win32');
    expect(folded.extraExemptPrefixes).toEqual(['docs/', 'memory.md']);
    expect(JSON.stringify(folded.trigger)).toContain('"src/core"');
    expect(JSON.stringify(folded.trigger)).toContain('"docs"');
    expect(JSON.stringify(folded.trigger)).toContain('"lib/"');
    expect(JSON.stringify(folded.trigger)).not.toMatch(/Src|DOCS|Lib/);
    expect(policy.extraExemptPrefixes).toEqual(['Docs/', 'MEMORY.md']);
    expect(JSON.stringify(policy.trigger)).toContain('Src/Core');
  });
});

describe('policy self-consistency (prototype of the policy test runner)', () => {
  it('every case evaluates the trigger to what it expects', () => {
    const policy = accepted(validInput());
    for (const testCase of policy.tests) {
      const { result } = evaluateExpression(policy.trigger, testCase.facts);
      expect(result, testCase.id).toBe(testCase.expect === 'trigger' ? 'true' : 'false');
    }
  });
});
