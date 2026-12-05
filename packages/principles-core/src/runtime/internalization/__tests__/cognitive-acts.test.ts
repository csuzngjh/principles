import { describe, expect, it } from 'vitest';
import {
  COGNITIVE_ACT_REGISTRY_VERSION,
  COGNITIVE_ACTS,
  STATE_PRESETS,
  type ActValidationContext,
  type CognitiveActId,
} from '../rule-policy/cognitive-acts.js';

const ctx: ActValidationContext = { projectRoot: '/work/proj', platform: 'linux', requiredCustomCheckIds: [] };

const VALID: Record<CognitiveActId, Record<string, unknown>> = {
  clarify: {
    goal: 'g',
    doneWhen: 'd',
    constraints: ['c'],
    openQuestions: [{ question: 'q', assumption: 'a', ifWrong: 'w' }],
  },
  investigate: {
    findings: [{ fact: 'f', evidence: 'e', verified: true }],
    existing: ['x'],
    affected: ['y'],
  },
  weigh: {
    options: [
      { name: 'minimal', summary: 's', pros: ['p'], cons: [] },
      { name: 'rewrite', summary: 's', pros: [], cons: ['c'] },
    ],
    choice: 'minimal',
    rationale: 'r',
    givenUp: 'g',
  },
  anticipate: { risks: [{ risk: 'r', howDetected: 'h' }], irreversible: [], rollback: 'rb' },
  diagnose: {
    symptom: 's',
    reproduction: 'r',
    hypotheses: [{ cause: 'c', check: 'k' }, { cause: 'c2', check: 'k2', result: '' }],
    nextStep: 'n',
  },
  scope: { inScope: ['src/a.ts', 'packages/core/'], outOfScope: [] },
  verify: { checks: [{ what: 'w', how: 'h', result: 'pass' }], gaps: [] },
  escalate: { question: 'q', options: ['o'], recommendation: 'r', ifUndecided: 'u' },
};

const IDS = Object.keys(VALID) as CognitiveActId[];

function paths(id: CognitiveActId, value: unknown, context: ActValidationContext = ctx): string[] {
  const outcome = COGNITIVE_ACTS[id].validateOutput(value, context);
  return outcome.ok ? [] : outcome.errors.map((e) => e.path);
}

describe('registry shape', () => {
  it('has version 1 and the eight acts with matching ids', () => {
    expect(COGNITIVE_ACT_REGISTRY_VERSION).toBe(1);
    expect(Object.keys(COGNITIVE_ACTS)).toEqual(IDS);
    for (const id of IDS) expect(COGNITIVE_ACTS[id].id).toBe(id);
  });

  it('marks only escalate as owner-trusted and gives it a fixed note in both locales', () => {
    for (const id of IDS) expect(COGNITIVE_ACTS[id].trust).toBe(id === 'escalate' ? 'owner' : 'self');
    expect(COGNITIVE_ACTS.escalate.text.en.fixedNote).toContain("Owner's decision");
    expect(COGNITIVE_ACTS.escalate.text['zh-CN'].fixedNote).toContain('Owner');
    expect(COGNITIVE_ACTS.clarify.text.en.fixedNote).toBeUndefined();
  });

  it('every act has non-empty text in both locales', () => {
    for (const id of IDS) {
      for (const locale of ['zh-CN', 'en'] as const) {
        const text = COGNITIVE_ACTS[id].text[locale];
        expect(text.name.length).toBeGreaterThan(0);
        expect(text.title.length).toBeGreaterThan(0);
        expect(text.oneLine.length).toBeGreaterThan(0);
        expect(text.doList.length).toBeGreaterThan(0);
        expect(text.dontList.length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the P-2 scope skeleton difference between locales', () => {
    expect(COGNITIVE_ACTS.scope.outputSkeleton['zh-CN'].inScope).toEqual(['相对路径或目录']);
    expect(COGNITIVE_ACTS.scope.outputSkeleton.en.inScope).toEqual(['relative path or directory']);
  });

  it('presets match Requirement 2.5', () => {
    expect(Object.keys(STATE_PRESETS)).toEqual(['plan', 'decide', 'diagnose', 'accept', 'consult']);
    expect(STATE_PRESETS.plan.acts).toEqual(['investigate', 'scope']);
    expect(STATE_PRESETS.decide.acts).toEqual(['clarify', 'investigate', 'weigh', 'anticipate']);
    expect(STATE_PRESETS.diagnose.acts).toEqual(['diagnose']);
    expect(STATE_PRESETS.accept.acts).toEqual(['verify']);
    expect(STATE_PRESETS.consult.acts).toEqual(['escalate']);
    expect(STATE_PRESETS.decide.name).toEqual({ 'zh-CN': '重大决策', en: 'Major decision' });
    expect(STATE_PRESETS.consult.name.en).toBe('Consult the Owner');
  });
});

describe.each(IDS)('%s validateOutput', (id) => {
  it('accepts a valid output', () => {
    expect(COGNITIVE_ACTS[id].validateOutput(VALID[id], ctx)).toEqual({ ok: true });
  });

  it('accepts the output skeleton shape keys (every skeleton key is a known field)', () => {
    const keys = Object.keys(COGNITIVE_ACTS[id].outputSkeleton.en);
    expect(keys.sort()).toEqual(Object.keys(VALID[id]).sort());
  });

  it('rejects non-objects with path $', () => {
    for (const bad of [null, undefined, 'x', 3, [], [VALID[id]]]) expect(paths(id, bad)).toEqual(['$']);
  });

  it('reports each missing required field by path', () => {
    const firstKey = Object.keys(VALID[id])[0] ?? '';
    const { [firstKey]: removed, ...rest } = VALID[id];
    void removed;
    expect(paths(id, rest)).toEqual([firstKey]);
  });

  it('rejects unknown fields and prototype-pollution keys', () => {
    expect(paths(id, { ...VALID[id], extra: 1 })).toEqual(['extra']);
    const polluted: unknown = JSON.parse(`{"__proto__": {"x": 1}, ${JSON.stringify(VALID[id]).slice(1)}`);
    expect(paths(id, polluted)).toContain('__proto__');
    for (const key of ['constructor', 'prototype']) {
      expect(paths(id, { ...VALID[id], [key]: 1 })).toContain(key);
    }
  });

  it('rejects wrong types and empty strings with the field path', () => {
    const [stringKey] = Object.entries(VALID[id]).find(([, v]) => typeof v === 'string') ?? [];
    if (stringKey !== undefined) {
      expect(paths(id, { ...VALID[id], [stringKey]: 7 })).toEqual([stringKey]);
      expect(paths(id, { ...VALID[id], [stringKey]: '   ' })).toEqual([stringKey]);
      expect(paths(id, { ...VALID[id], [stringKey]: 'x'.repeat(2001) })).toEqual([stringKey]);
    }
    const [arrayKey] = Object.entries(VALID[id]).find(([, v]) => Array.isArray(v)) ?? [];
    expect(paths(id, { ...VALID[id], [arrayKey as string]: 'not-an-array' })).toEqual([arrayKey]);
  });
});

describe('element-level validation', () => {
  it('clarify: element path for a bad openQuestions item and over-long constraint', () => {
    expect(paths('clarify', { ...VALID.clarify, openQuestions: [{ question: 'q', assumption: 'a' }] })).toEqual([
      'openQuestions[0].ifWrong',
    ]);
    expect(paths('clarify', { ...VALID.clarify, constraints: ['ok', 'x'.repeat(501)] })).toEqual(['constraints[1]']);
    expect(paths('clarify', { ...VALID.clarify, constraints: Array(21).fill('c') })).toEqual(['constraints']);
  });

  it('investigate: findings need 1..50 items with boolean verified', () => {
    expect(paths('investigate', { ...VALID.investigate, findings: [] })).toEqual(['findings']);
    expect(
      paths('investigate', { ...VALID.investigate, findings: [{ fact: 'f', evidence: 'e', verified: 'yes' }] }),
    ).toEqual(['findings[0].verified']);
  });

  it('diagnose: hypotheses 1..5, optional result up to 1000', () => {
    expect(paths('diagnose', { ...VALID.diagnose, hypotheses: [] })).toEqual(['hypotheses']);
    expect(
      paths('diagnose', { ...VALID.diagnose, hypotheses: [{ cause: 'c', check: 'k', result: 'x'.repeat(1001) }] }),
    ).toEqual(['hypotheses[0].result']);
  });

  it('anticipate and escalate: lower bounds on arrays', () => {
    expect(paths('anticipate', { ...VALID.anticipate, risks: [] })).toEqual(['risks']);
    expect(paths('escalate', { ...VALID.escalate, options: [] })).toEqual(['options']);
    expect(paths('escalate', { ...VALID.escalate, options: Array(7).fill('o') })).toEqual(['options']);
  });
});

describe('weigh', () => {
  it('needs at least two options', () => {
    expect(paths('weigh', { ...VALID.weigh, options: [(VALID.weigh.options as unknown[])[0]] })).toEqual(['options']);
  });

  it('rejects a choice that is not an option name', () => {
    expect(paths('weigh', { ...VALID.weigh, choice: 'other' })).toEqual(['choice']);
  });

  it('rejects duplicate option names (after trim) at the duplicate item', () => {
    const dup = {
      ...VALID.weigh,
      options: [
        { name: 'a', summary: 's', pros: [], cons: [] },
        { name: ' a ', summary: 's', pros: [], cons: [] },
      ],
      choice: 'a',
    };
    expect(paths('weigh', dup)).toEqual(['options[1].name']);
  });
});

describe('scope inScope paths', () => {
  const bad = (p: unknown): string[] => paths('scope', { ...VALID.scope, inScope: [p] });

  it.each(['.', './', '', '  ', '..', '../x', 'a/../b', 'a\\..\\b', '/etc', '\\x', 'C:\\x', 'c:/x', 'C:x', './.'])(
    'rejects %j',
    (p) => {
      expect(bad(p)).toEqual(['inScope[0]']);
    },
  );

  it('rejects non-strings and NUL', () => {
    expect(bad(5)).toEqual(['inScope[0]']);
    expect(bad('a\0b')).toEqual(['inScope[0]']);
  });

  it('accepts nested relative paths with either separator and ./ prefix', () => {
    expect(bad('./src/a.ts')).toEqual([]);
    expect(bad('src\\a.ts')).toEqual([]);
  });

  it('reports an unusable projectRoot instead of accepting', () => {
    const outcome = COGNITIVE_ACTS.scope.validateOutput(VALID.scope, { ...ctx, projectRoot: 'relative/root' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]?.message).toMatch(/inside the project root/);
  });

  it('works with a win32 root', () => {
    const win = { ...ctx, projectRoot: 'C:\\work\\proj\\', platform: 'win32' };
    expect(paths('scope', { ...VALID.scope, inScope: ['src\\a.ts'] }, win)).toEqual([]);
    expect(paths('scope', { ...VALID.scope, inScope: ['..\\x'] }, win)).toEqual(['inScope[0]']);
  });

  it('limits inScope to 50 items', () => {
    expect(paths('scope', { ...VALID.scope, inScope: Array(51).fill('a') })).toEqual(['inScope']);
  });
});

describe('verify', () => {
  it.each(['PASS', 'ok', '', 1, null])('rejects result %j', (result) => {
    expect(paths('verify', { ...VALID.verify, checks: [{ what: 'w', how: 'h', result }] })).toEqual([
      'checks[0].result',
    ]);
  });

  it.each(['pass', 'fail', 'not_run'])('accepts result %s', (result) => {
    expect(paths('verify', { ...VALID.verify, checks: [{ what: 'w', how: 'h', result }] })).toEqual([]);
  });
});

describe('customAnswers', () => {
  const required = { ...ctx, requiredCustomCheckIds: ['c1', 'c2'] };

  it('is optional when nothing is required (absent or empty object)', () => {
    expect(paths('verify', VALID.verify)).toEqual([]);
    expect(paths('verify', { ...VALID.verify, customAnswers: {} })).toEqual([]);
  });

  it('requires an answer for every required id', () => {
    expect(paths('verify', VALID.verify, required)).toEqual(['customAnswers.c1', 'customAnswers.c2']);
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: 'a' } }, required)).toEqual(['customAnswers.c2']);
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: 'a', c2: 'b' } }, required)).toEqual([]);
  });

  it('rejects answers for ids that are not required, also when nothing is required', () => {
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: 'a', c2: 'b', c3: 'x' } }, required)).toEqual([
      'customAnswers.c3',
    ]);
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: 'a' } })).toEqual(['customAnswers.c1']);
  });

  it('enforces 1..1000 characters and string type', () => {
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: '', c2: 'b' } }, required)).toEqual(['customAnswers.c1']);
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: 'x'.repeat(1001), c2: 'b' } }, required)).toEqual([
      'customAnswers.c1',
    ]);
    expect(paths('verify', { ...VALID.verify, customAnswers: { c1: 'x'.repeat(1000), c2: 3 } }, required)).toEqual([
      'customAnswers.c2',
    ]);
  });

  it('rejects a non-object customAnswers and polluted keys', () => {
    expect(paths('verify', { ...VALID.verify, customAnswers: ['a'] })).toEqual(['customAnswers']);
    const polluted: unknown = JSON.parse('{"__proto__": "x"}');
    expect(paths('verify', { ...VALID.verify, customAnswers: polluted })).toContain('customAnswers.__proto__');
  });

  it('does not treat inherited names as required ids', () => {
    const inherited = { ...ctx, requiredCustomCheckIds: ['toString'] };
    expect(paths('verify', { ...VALID.verify, customAnswers: {} }, inherited)).toEqual(['customAnswers.toString']);
  });
});
