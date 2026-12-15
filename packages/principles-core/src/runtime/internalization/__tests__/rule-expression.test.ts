import { describe, expect, it } from 'vitest';
import {
  ACTION_KINDS,
  COMMAND_CLASSES,
  checkExpression,
  evaluateExpression,
  type ExprFacts,
  type ExprResult,
  type HistoryRow,
} from '../rule-policy/rule-expression.js';
import { FACT_CATALOG } from '../rule-policy/fact-catalog.js';

function accept(input: unknown) {
  const checked = checkExpression(input);
  if (!checked.ok) throw new Error(`expected accepted, got ${JSON.stringify(checked.errors)}`);
  return checked;
}

function paths(input: unknown): string[] {
  const checked = checkExpression(input);
  if (checked.ok) throw new Error('expected rejection');
  return checked.errors.map((error) => error.path);
}

function run(input: unknown, facts: ExprFacts, opts?: { maxSteps?: number }) {
  return evaluateExpression(accept(input).expr, facts, opts);
}

function result(input: unknown, facts: ExprFacts): ExprResult {
  return run(input, facts).result;
}

const UNKNOWN = { unknown: true, reason: 'not_collected' } as const;
const hasWrites = { fact: 'session.hasWrites' };
const sensitive = { fact: 'action.isSensitivePath' };

function row(partial: Partial<HistoryRow>): HistoryRow {
  return { kind: 'execute', tool: 'Bash', outcome: 'success', commandClasses: [], targets: [], ...partial };
}

function nested(shape: 'not' | 'and', levels: number): unknown {
  let node: unknown = { const: true };
  for (let i = 0; i < levels; i += 1) node = shape === 'not' ? { not: node } : { and: [node] };
  return node;
}

describe('checkExpression: accepted shapes', () => {
  const cases: readonly (readonly [string, unknown, { nodes: number; depth: number }])[] = [
    ['const bool', { const: true }, { nodes: 1, depth: 1 }],
    ['fact bool', hasWrites, { nodes: 1, depth: 1 }],
    ['known', { known: 'session.lastWriteAt' }, { nodes: 1, depth: 1 }],
    ['and', { and: [hasWrites, sensitive] }, { nodes: 3, depth: 2 }],
    ['or', { or: [hasWrites, sensitive] }, { nodes: 3, depth: 2 }],
    ['not', { not: hasWrites }, { nodes: 2, depth: 2 }],
    ['cmp number', { cmp: '>=', left: { fact: 'session.toolFailureStreak' }, right: { const: 3 } }, { nodes: 3, depth: 2 }],
    ['cmp text enum', { cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } }, { nodes: 3, depth: 2 }],
    ['cmp time/time', { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } }, { nodes: 3, depth: 2 }],
    ['in', { in: { fact: 'action.kind' }, list: { const: ['write', 'execute'] } }, { nodes: 3, depth: 2 }],
    ['anyIn', { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit'] } }, { nodes: 3, depth: 2 }],
    ['anyUnder', { anyUnder: { fact: 'action.targets' }, prefixes: ['src/config/'] }, { nodes: 2, depth: 2 }],
    ['allUnder', { allUnder: { fact: 'action.targets' }, prefixes: ['docs'] }, { nodes: 2, depth: 2 }],
    [
      'countHistory',
      { cmp: '>', left: { countHistory: { kind: ['write'], outcome: ['failure'], under: ['src'] }, window: 5 }, right: { const: 2 } },
      { nodes: 3, depth: 2 },
    ],
    ['countHistory default window', { cmp: '>', left: { countHistory: {} }, right: { const: 0 } }, { nodes: 3, depth: 2 }],
  ];
  it.each(cases)('%s', (_name, input, stats) => {
    const checked = accept(input);
    expect(checked.stats).toEqual(stats);
    expect(checked.expr).toEqual(input);
  });

  it.each(['>', '>='] as const)('accepts %s for a left-side lower-bound session.writeTargets fact', (op) => {
    expect(accept({ cmp: op, left: { fact: 'session.writeTargets' }, right: { const: 2 } }).expr).toEqual({ cmp: op, left: { fact: 'session.writeTargets' }, right: { const: 2 } });
  });

  it.each(['<', '<='] as const)('accepts %s for a right-side lower-bound session.writeTargets fact', (op) => {
    expect(accept({ cmp: op, left: { const: 2 }, right: { fact: 'session.writeTargets' } }).expr).toEqual({ cmp: op, left: { const: 2 }, right: { fact: 'session.writeTargets' } });
  });

  it('returns a copy, not the caller object', () => {
    const input = { and: [hasWrites] };
    expect(accept(input).expr).not.toBe(input);
  });

  it('keeps the closed enums equal to the Fact_Catalog', () => {
    expect([...ACTION_KINDS].sort()).toEqual([...(FACT_CATALOG['action.kind'].enumValues ?? [])].sort());
    expect([...COMMAND_CLASSES].sort()).toEqual([...(FACT_CATALOG['action.commandClasses'].enumValues ?? [])].sort());
  });
});

describe('checkExpression: rejections with paths', () => {
  const pollution = JSON.parse('{"__proto__": {"x": 1}}') as unknown;
  const rejects: readonly (readonly [string, unknown, string])[] = [
    ['not an object', 5, '$'],
    ['null', null, '$'],
    ['array', [], '$'],
    ['unknown shape', { foo: 1 }, '$'],
    ['two shape keys', { fact: 'session.hasWrites', known: 'session.hasWrites' }, '$'],
    ['unknown field', { fact: 'session.hasWrites', extra: 1 }, '$.extra'],
    ['prototype key at root', pollution, '$.__proto__'],
    ['prototype key nested', { and: [pollution] }, '$.and[0].__proto__'],
    ['unknown fact id', { fact: 'nope' }, '$.fact'],
    ['inherited fact id', { fact: 'toString' }, '$.fact'],
    ['known unknown id', { known: 'nope' }, '$.known'],
    ['trigger not bool', { const: 1 }, '$'],
    ['number inside and', { and: [hasWrites, { const: 1 }] }, '$.and[1]'],
    ['number inside not', { not: { fact: 'session.writeTargets' } }, '$.not'],
    ['cmp type mismatch', { cmp: '==', left: { fact: 'session.writeTargets' }, right: { const: 'x' } }, '$.cmp'],
    ['cmp text with >', { cmp: '>', left: { fact: 'action.tool' }, right: { const: 'x' } }, '$.cmp'],
    ['cmp on bool', { cmp: '>', left: hasWrites, right: { const: true } }, '$.cmp'],
    ['cmp bad operator', { cmp: '=~', left: { const: 1 }, right: { const: 1 } }, '$.cmp'],
    ['lower-bound equality rejected', { cmp: '==', left: { fact: 'session.writeTargets' }, right: { const: 2 } }, '$.cmp'],
    ['lower-bound less-than rejected', { cmp: '<', left: { fact: 'session.writeTargets' }, right: { const: 3 } }, '$.cmp'],
    ['lower-bound greater-than rejected on the right side', { cmp: '>', left: { const: 3 }, right: { fact: 'session.writeTargets' } }, '$.cmp'],
    ['lower-bound greater-or-equal rejected on the right side', { cmp: '>=', left: { const: 3 }, right: { fact: 'session.writeTargets' } }, '$.cmp'],
    ['two lower-bound facts rejected', { cmp: '>', left: { fact: 'session.writeTargets' }, right: { fact: 'session.writeTargets' } }, '$.cmp'],
    ['cmp missing right', { cmp: '==', left: { const: 1 } }, '$.cmp.right'],
    ['cmp enum outside', { cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'scary' } }, '$.cmp.right.const'],
    ['time vs constant', { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { const: 5 } }, '$.cmp'],
    ['history read directly', { cmp: '>', left: { fact: 'history' }, right: { const: 1 } }, '$.cmp.left.fact'],
    ['known history', { known: 'history' }, '$.known'],
    ['in left not text', { in: hasWrites, list: { const: ['a'] } }, '$.in'],
    ['in list not const', { in: { fact: 'action.tool' }, list: { fact: 'action.commandClasses' } }, '$.in.list'],
    ['in enum outside', { in: { fact: 'action.bashRisk' }, list: { const: ['dangerous', 'bogus'] } }, '$.in.list.const[1]'],
    ['anyIn left not textlist', { anyIn: { fact: 'action.tool' }, list: { const: ['a'] } }, '$.anyIn'],
    ['anyIn enum outside', { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_rewrite', 'x'] } }, '$.anyIn.list.const[1]'],
    ['anyUnder left not pathlist', { anyUnder: { fact: 'action.commandClasses' }, prefixes: ['a'] }, '$.anyUnder'],
    ['prefix empty', { anyUnder: { fact: 'action.targets' }, prefixes: [''] }, '$.anyUnder.prefixes[0]'],
    ['prefix dotdot', { allUnder: { fact: 'action.targets' }, prefixes: ['src', '../x'] }, '$.allUnder.prefixes[1]'],
    ['prefix wildcard', { anyUnder: { fact: 'action.targets' }, prefixes: ['src/*'] }, '$.anyUnder.prefixes[0]'],
    ['prefix absolute', { anyUnder: { fact: 'action.targets' }, prefixes: ['/etc'] }, '$.anyUnder.prefixes[0]'],
    ['prefix backslash root', { anyUnder: { fact: 'action.targets' }, prefixes: ['\\x'] }, '$.anyUnder.prefixes[0]'],
    ['prefix drive', { anyUnder: { fact: 'action.targets' }, prefixes: ['C:/x'] }, '$.anyUnder.prefixes[0]'],
    ['prefix empty list', { anyUnder: { fact: 'action.targets' }, prefixes: [] }, '$.anyUnder.prefixes'],
    ['prefix too long', { anyUnder: { fact: 'action.targets' }, prefixes: ['a'.repeat(201)] }, '$.anyUnder.prefixes[0]'],
    ['window zero', { cmp: '>', left: { countHistory: {}, window: 0 }, right: { const: 1 } }, '$.cmp.left.countHistory.window'],
    ['window 101', { cmp: '>', left: { countHistory: {}, window: 101 }, right: { const: 1 } }, '$.cmp.left.countHistory.window'],
    ['window fractional', { cmp: '>', left: { countHistory: {}, window: 1.5 }, right: { const: 1 } }, '$.cmp.left.countHistory.window'],
    ['window text', { cmp: '>', left: { countHistory: {}, window: '5' }, right: { const: 1 } }, '$.cmp.left.countHistory.window'],
    ['filter outcome', { cmp: '>', left: { countHistory: { outcome: ['bad'] } }, right: { const: 1 } }, '$.cmp.left.countHistory.outcome[0]'],
    ['filter kind', { cmp: '>', left: { countHistory: { kind: ['delete'] } }, right: { const: 1 } }, '$.cmp.left.countHistory.kind[0]'],
    ['filter commandClass', { cmp: '>', left: { countHistory: { commandClass: ['x'] } }, right: { const: 1 } }, '$.cmp.left.countHistory.commandClass[0]'],
    ['filter under', { cmp: '>', left: { countHistory: { under: ['..'] } }, right: { const: 1 } }, '$.cmp.left.countHistory.under[0]'],
    ['filter unknown key', { cmp: '>', left: { countHistory: { foo: [1] } }, right: { const: 1 } }, '$.cmp.left.countHistory.foo'],
    ['filter empty list', { cmp: '>', left: { countHistory: { kind: [] } }, right: { const: 1 } }, '$.cmp.left.countHistory.kind'],
    ['filter not object', { cmp: '>', left: { countHistory: 'x' }, right: { const: 1 } }, '$.cmp.left.countHistory'],
    ['string 201', { cmp: '==', left: { fact: 'action.tool' }, right: { const: 'a'.repeat(201) } }, '$.cmp.right.const'],
    ['list 51', { in: { fact: 'action.tool' }, list: { const: Array.from({ length: 51 }, () => 'a') } }, '$.in.list.const'],
    ['and 21 children', { and: Array.from({ length: 21 }, () => hasWrites) }, '$.and'],
    ['or 21 children', { or: Array.from({ length: 21 }, () => hasWrites) }, '$.or'],
    ['empty and', { and: [] }, '$.and'],
    ['empty or', { or: [] }, '$.or'],
  ];
  it.each(rejects)('%s', (_name, input, path) => {
    expect(paths(input)).toContain(path);
  });

  it('collects every error, not only the first', () => {
    expect(paths({ and: [{ const: 1 }, { const: 'x' }, { fact: 'nope' }] }).sort()).toEqual(['$.and[0]', '$.and[1]', '$.and[2].fact']);
  });

  it('accepts exactly 200 nodes and rejects the 201st, naming it', () => {
    const group = (size: number) => ({ and: Array.from({ length: size }, () => ({ const: true })) });
    const ok = { and: [...Array.from({ length: 19 }, () => group(9)), group(8)] };
    expect(accept(ok).stats.nodes).toBe(200);
    const tooMany = { and: Array.from({ length: 20 }, () => group(9)) };
    expect(paths(tooMany)).toEqual(['$.and[19].and[8]']);
  });

  it('accepts depth 12 and rejects depth 13', () => {
    expect(accept(nested('not', 11)).stats.depth).toBe(12);
    expect(paths(nested('not', 12))).toHaveLength(1);
  });

  it('stops early on hostile input', () => {
    expect(paths({ and: new Array<unknown>(1_000_000).fill({ const: true }) })).toEqual(['$.and']);
    expect(paths(nested('not', 100_000))).toHaveLength(1);
  });
});

describe('evaluateExpression: three-valued logic', () => {
  const values = { T: true, F: false, U: UNKNOWN } as const;
  type Key = keyof typeof values;
  const andTable: Record<string, ExprResult> = {
    TT: 'true', TF: 'false', TU: 'unknown', FT: 'false', FF: 'false', FU: 'false', UT: 'unknown', UF: 'false', UU: 'unknown',
  };
  const orTable: Record<string, ExprResult> = {
    TT: 'true', TF: 'true', TU: 'true', FT: 'true', FF: 'false', FU: 'unknown', UT: 'true', UF: 'unknown', UU: 'unknown',
  };
  const keys: readonly Key[] = ['T', 'F', 'U'];
  const pairs = keys.flatMap((a) => keys.map((b) => `${a}${b}` as const));

  it.each(pairs)('and/or %s', (pair) => {
    const facts: ExprFacts = { 'session.hasWrites': values[pair.charAt(0) as Key], 'action.isSensitivePath': values[pair.charAt(1) as Key] };
    expect(result({ and: [hasWrites, sensitive] }, facts)).toBe(andTable[pair]);
    expect(result({ or: [hasWrites, sensitive] }, facts)).toBe(orTable[pair]);
  });

  it.each([
    ['T', 'false'],
    ['F', 'true'],
    ['U', 'unknown'],
  ] as const)('not %s', (key, expected) => {
    expect(result({ not: hasWrites }, { 'session.hasWrites': values[key] })).toBe(expected);
  });

  it('missing, marked-unknown and mistyped facts are all unknown, with a reason', () => {
    expect(run(hasWrites, {}).trace.unknownFacts).toEqual([{ id: 'session.hasWrites', reason: 'fact_missing' }]);
    expect(run(hasWrites, { 'session.hasWrites': UNKNOWN }).trace.unknownFacts).toEqual([{ id: 'session.hasWrites', reason: 'not_collected' }]);
    expect(run(hasWrites, { 'session.hasWrites': 'yes' }).trace.unknownFacts).toEqual([{ id: 'session.hasWrites', reason: 'type_mismatch' }]);
  });

  it('known is never unknown', () => {
    const known = { known: 'session.lastWriteAt' };
    expect(result(known, {})).toBe('false');
    expect(result(known, { 'session.lastWriteAt': UNKNOWN })).toBe('false');
    expect(result(known, { 'session.lastWriteAt': '2026-01-01T00:00:00Z' })).toBe('true');
    expect(result({ not: known }, {})).toBe('true');
  });
});

describe('evaluateExpression: leaf conditions', () => {
  const streak = { fact: 'session.toolFailureStreak' };

  it.each([
    ['==', 'true'], ['!=', 'false'], ['>', 'false'], ['>=', 'true'], ['<', 'false'], ['<=', 'true'],
  ] as const)('cmp number %s against equal operands', (op, expected) => {
    expect(result({ cmp: op, left: streak, right: { const: 3 } }, { 'session.toolFailureStreak': 3 })).toBe(expected);
  });

  it('cmp number is unknown when an operand is unknown', () => {
    expect(result({ cmp: '>=', left: streak, right: { const: 3 } }, {})).toBe('unknown');
  });

  it('cmp text uses == and !=', () => {
    const facts: ExprFacts = { 'action.bashRisk': 'dangerous' };
    expect(result({ cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } }, facts)).toBe('true');
    expect(result({ cmp: '!=', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } }, facts)).toBe('false');
  });

  it('cmp time parses ISO strings and epoch numbers; unparseable is unknown with a reason', () => {
    const later = { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    expect(result(later, { 'session.lastWriteAt': '2026-01-02T00:00:00Z', 'session.previousHighImpactAt': '2026-01-01T00:00:00Z' })).toBe('true');
    expect(result(later, { 'session.lastWriteAt': 2000, 'session.previousHighImpactAt': 1000 })).toBe('true');
    const bad = run(later, { 'session.lastWriteAt': 'garbage', 'session.previousHighImpactAt': '2026-01-01T00:00:00Z' });
    expect(bad.result).toBe('unknown');
    expect(bad.trace.unknownFacts).toEqual([{ id: 'session.lastWriteAt', reason: 'time_unparseable' }]);
  });

  it('cmp time accepts the representable Date boundary and rejects numbers outside it', () => {
    const later = { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    expect(result(later, { 'session.lastWriteAt': 8.64e15, 'session.previousHighImpactAt': 8.64e15 - 1 })).toBe('true');
    const outside = run(later, { 'session.lastWriteAt': 8.64e15 + 1, 'session.previousHighImpactAt': 0 });
    expect(outside.result).toBe('unknown');
    expect(outside.trace.unknownFacts).toEqual([{ id: 'session.lastWriteAt', reason: 'time_unparseable' }]);
    const negativeOutside = run(later, { 'session.lastWriteAt': -8.64e15 - 1, 'session.previousHighImpactAt': 0 });
    expect(negativeOutside.trace.unknownFacts).toEqual([{ id: 'session.lastWriteAt', reason: 'time_unparseable' }]);
  });

  it('cmp time accepts explicit offsets but rejects timezone-less datetimes instead of reading the host timezone', () => {
    const same = { cmp: '==', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    expect(result(same, { 'session.lastWriteAt': '2026-01-01T10:00:00+08:00', 'session.previousHighImpactAt': '2026-01-01T02:00:00Z' })).toBe('true');
    const local = run(same, { 'session.lastWriteAt': '2026-01-01T10:00:00', 'session.previousHighImpactAt': '2026-01-01T10:00:00Z' });
    expect(local.result).toBe('unknown');
    expect(local.trace.unknownFacts).toEqual([{ id: 'session.lastWriteAt', reason: 'time_unparseable' }]);
  });

  it('cmp time rejects impossible calendar dates instead of accepting Date.parse rollover', () => {
    const later = { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    const rolled = run(later, { 'session.lastWriteAt': '2026-02-30T00:00:00Z', 'session.previousHighImpactAt': '2026-01-01T00:00:00Z' });
    expect(rolled.result).toBe('unknown');
    expect(rolled.trace.unknownFacts).toEqual([{ id: 'session.lastWriteAt', reason: 'time_unparseable' }]);
  });

  it('in and anyIn', () => {
    const inExpr = { in: { fact: 'action.kind' }, list: { const: ['write', 'execute'] } };
    expect(result(inExpr, { 'action.kind': 'execute' })).toBe('true');
    expect(result(inExpr, { 'action.kind': 'read' })).toBe('false');
    expect(result(inExpr, {})).toBe('unknown');
    const anyIn = { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } };
    expect(result(anyIn, { 'action.commandClasses': ['vcs_publish'] })).toBe('true');
    expect(result(anyIn, { 'action.commandClasses': ['vcs_rewrite'] })).toBe('false');
    expect(result(anyIn, { 'action.commandClasses': [] })).toBe('false');
    expect(result(anyIn, { 'action.commandClasses': UNKNOWN })).toBe('unknown');
  });

  it('anyUnder / allUnder use whole-segment prefixes; empty allUnder is false', () => {
    const anyUnder = { anyUnder: { fact: 'action.targets' }, prefixes: ['src/a'] };
    expect(result(anyUnder, { 'action.targets': ['src/a/x.ts'] })).toBe('true');
    expect(result(anyUnder, { 'action.targets': ['src/a'] })).toBe('true');
    expect(result(anyUnder, { 'action.targets': ['src/ab/x.ts'] })).toBe('false');
    expect(result(anyUnder, { 'action.targets': [] })).toBe('false');
    expect(result({ anyUnder: { fact: 'action.targets' }, prefixes: ['src/a/'] }, { 'action.targets': ['src/a/x'] })).toBe('true');
    const allUnder = { allUnder: { fact: 'action.targets' }, prefixes: ['docs', 'src/a'] };
    expect(result(allUnder, { 'action.targets': ['docs/x.md', 'src/a/y.ts'] })).toBe('true');
    expect(result(allUnder, { 'action.targets': ['docs/x.md', 'src/ab/y.ts'] })).toBe('false');
    expect(result(allUnder, { 'action.targets': [] })).toBe('false');
    expect(result(allUnder, {})).toBe('unknown');
  });
});

describe('checkExpression: repair guidance for malformed model syntax', () => {
  it('suggests cmp for a bare operator node and lists valid node forms', () => {
    const checked = checkExpression({ '>=': [{ fact: 'session.writeTargets' }, { const: 3 }] });
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.errors[0]?.message).toContain('closest valid shape "cmp"');
      expect(checked.errors[0]?.message).toContain('{"fact":"session.hasWrites"}');
      expect(checked.errors[0]?.message).toContain('{"cmp":">="');
    }
  });

  it('suggests the closest allowed key for an unknown node field', () => {
    const checked = checkExpression({ fact: 'session.hasWrites', facts: true });
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.errors[0]?.path).toBe('$.facts');
      expect(checked.errors[0]?.message).toContain('closest allowed key "fact"');
      expect(checked.errors[0]?.message).toContain('valid node forms');
    }
  });

  it('suggests commandClass when a model pluralizes the countHistory filter key', () => {
    const checked = checkExpression({ cmp: '>=', left: { countHistory: { commandClasses: ['vcs_commit'] }, window: 10 }, right: { const: 1 } });
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.errors[0]?.path).toBe('$.cmp.left.countHistory.commandClasses');
      expect(checked.errors[0]?.message).toContain('closest allowed key "commandClass"');
    }
  });
});

describe('evaluateExpression: countHistory', () => {
  const failedExec = row({ outcome: 'failure' });
  const okExec = row({});
  const countAtLeast = (filter: object, window: number | undefined, n: number) => ({
    cmp: '>=',
    left: window === undefined ? { countHistory: filter } : { countHistory: filter, window },
    right: { const: n },
  });

  it('counts within the most recent window (index 0 is newest)', () => {
    const rows = [failedExec, okExec, failedExec, failedExec];
    const expr = (window: number) => countAtLeast({ outcome: ['failure'] }, window, 2);
    expect(result(expr(3), { history: rows })).toBe('true');
    expect(result(expr(2), { history: rows })).toBe('false');
    expect(result(expr(100), { history: rows })).toBe('true');
  });

  it('ANDs filter fields and ORs values inside a field', () => {
    const rows = [
      row({ kind: 'write', outcome: 'failure', targets: ['src/a.ts'], tool: 'Edit' }),
      row({ kind: 'execute', outcome: 'failure', commandClasses: ['vcs_commit'], tool: 'Bash' }),
      row({ kind: 'write', outcome: 'success', targets: ['src/b.ts'], tool: 'Edit' }),
    ];
    const expectCount = (filter: object, count: number): void => {
      const { conditions } = run({ cmp: '>=', left: { countHistory: filter }, right: { const: 0 } }, { history: rows }).trace;
      expect(conditions[0]?.detail).toMatchObject({ kind: 'cmp', left: { count } });
    };
    expectCount({}, 3);
    expectCount({ kind: ['write'] }, 2);
    expectCount({ kind: ['write', 'execute'] }, 3);
    expectCount({ kind: ['write'], outcome: ['failure'] }, 1);
    expectCount({ commandClass: ['vcs_commit', 'vcs_rewrite'] }, 1);
    expectCount({ under: ['src'] }, 2);
    expectCount({ under: ['src/a.ts'], tool: ['Edit'] }, 1);
    expectCount({ tool: ['Nope'] }, 0);
  });

  it('is unknown when history is unavailable, absent or malformed', () => {
    const expr = countAtLeast({}, undefined, 0);
    expect(run(expr, { history: UNKNOWN }).trace.unknownFacts).toEqual([{ id: 'history', reason: 'not_collected' }]);
    expect(run(expr, {}).result).toBe('unknown');
    expect(run(expr, { history: [{ kind: 'bogus' }] as unknown as readonly HistoryRow[] }).trace.unknownFacts).toEqual([
      { id: 'history', reason: 'malformed_history' },
    ]);
  });

  it('counts only available rows when fewer than the window', () => {
    expect(result(countAtLeast({}, 50, 2), { history: [okExec, okExec] })).toBe('true');
    expect(result(countAtLeast({}, 50, 3), { history: [okExec, okExec] })).toBe('false');
  });
});

describe('evaluateExpression: step bound', () => {
  it('stays within nodes x 100 and counts scanned rows', () => {
    const expr = { cmp: '>=', left: { countHistory: {} }, right: { const: 1 } };
    const evaluated = run(expr, { history: Array.from({ length: 150 }, () => row({})) });
    expect(evaluated.steps).toBe(2 + 100);
    expect(evaluated.steps).toBeLessThanOrEqual(3 * 100);
  });

  it('turns an exhausted budget into unknown with a note instead of throwing', () => {
    const evaluated = run({ and: [hasWrites, sensitive] }, { 'session.hasWrites': true, 'action.isSensitivePath': true }, { maxSteps: 2 });
    expect(evaluated.result).toBe('unknown');
    expect(evaluated.trace.notes).toContain('step_budget_exceeded');
  });

  it('is deterministic', () => {
    const expr = { or: [hasWrites, { anyUnder: { fact: 'action.targets' }, prefixes: ['src'] }] };
    const facts: ExprFacts = { 'session.hasWrites': false, 'action.targets': ['src/x'] };
    expect(run(expr, facts)).toEqual(run(expr, facts));
  });
});

describe('evaluateExpression: trace', () => {
  const targetsUnderSrc = { anyUnder: { fact: 'action.targets' }, prefixes: ['src'] };
  const kinds = (input: unknown, facts: ExprFacts) => run(input, facts).trace.conditions.map((c) => `${c.leaf}${c.negated ? '!' : ''}`);

  it('and keeps every child, or keeps only the first true child', () => {
    const facts: ExprFacts = { 'session.hasWrites': true, 'action.isSensitivePath': true, 'action.targets': ['src/x'] };
    expect(kinds({ and: [hasWrites, targetsUnderSrc] }, facts)).toEqual(['fact', 'anyUnder']);
    expect(kinds({ or: [targetsUnderSrc, hasWrites] }, facts)).toEqual(['anyUnder']);
    expect(kinds({ or: [{ not: hasWrites }, sensitive, hasWrites] }, facts)).toEqual(['fact']);
    expect(run({ or: [{ not: hasWrites }, sensitive, hasWrites] }, facts).trace.conditions[0]?.facts).toEqual([
      { id: 'action.isSensitivePath', value: true },
    ]);
  });

  it('not keeps the counter-evidence marked negated; double negation cancels', () => {
    const cmp = { cmp: '>=', left: { fact: 'session.toolFailureStreak' }, right: { const: 3 } };
    const facts: ExprFacts = { 'session.toolFailureStreak': 1, 'session.hasWrites': false, 'action.isSensitivePath': false };
    expect(kinds({ not: cmp }, facts)).toEqual(['cmp!']);
    expect(kinds({ not: { not: { not: cmp } } }, facts)).toEqual(['cmp!']);
    expect(kinds({ not: { not: { not: { not: cmp } } } }, { 'session.toolFailureStreak': 5 })).toEqual(['cmp']);
    expect(kinds({ not: { and: [hasWrites, sensitive] } }, { 'session.hasWrites': false, 'action.isSensitivePath': true })).toEqual(['fact!']);
    expect(kinds({ not: { or: [hasWrites, sensitive] } }, facts)).toEqual(['fact!', 'fact!']);
  });

  it('records the unknown sources when false or unknown, and no conditions', () => {
    const falseWithUnknown = run({ and: [hasWrites, sensitive] }, { 'action.isSensitivePath': false });
    expect(falseWithUnknown.result).toBe('false');
    expect(falseWithUnknown.trace.conditions).toEqual([]);
    expect(falseWithUnknown.trace.unknownFacts).toEqual([{ id: 'session.hasWrites', reason: 'fact_missing' }]);
    const trueResult = run({ or: [hasWrites, sensitive] }, { 'session.hasWrites': true });
    expect(trueResult.trace.unknownFacts).toEqual([]);
  });

  it('records the compared values and the detail used for rendering', () => {
    const expr = { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } };
    const [leaf] = run(expr, { 'session.writeTargets': 4 }).trace.conditions;
    expect(leaf).toEqual({
      leaf: 'cmp',
      facts: [{ id: 'session.writeTargets', value: 4 }],
      detail: { kind: 'cmp', op: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
    });
    const [under] = run(targetsUnderSrc, { 'action.targets': ['docs/a', 'src/x/1', 'src/x/2', 'src/y', 'src/z'] }).trace.conditions;
    expect(under?.detail).toMatchObject({ kind: 'anyUnder', hits: ['src/x/1', 'src/x/2', 'src/y'], hitPrefix: 'src' });
  });

  it('truncates long strings and lists', () => {
    const long = run({ cmp: '!=', left: { fact: 'action.tool' }, right: { const: 'a' } }, { 'action.tool': 'x'.repeat(500) });
    const fact = long.trace.conditions[0]?.facts[0];
    expect(fact?.truncated).toBe(true);
    expect(typeof fact?.value === 'string' ? fact.value.length : -1).toBe(200);
    const many = Array.from({ length: 30 }, (_unused, i) => `src/f${i}`);
    const listFact = run(targetsUnderSrc, { 'action.targets': many }).trace.conditions[0]?.facts[0];
    expect(listFact?.truncated).toBe(true);
    expect(Array.isArray(listFact?.value) ? listFact.value.length : -1).toBe(10);
  });
});

describe('design §9 examples', () => {
  const configWrites = {
    and: [
      { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
      { anyUnder: { fact: 'action.targets' }, prefixes: ['src/config/'] },
    ],
  };
  const dangerousOrRewrite = {
    or: [
      { cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } },
      { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_rewrite'] } },
    ],
  };
  const failureStreak = { cmp: '>=', left: { fact: 'session.toolFailureStreak' }, right: { const: 3 } };
  const commitAfterWrites = {
    and: [{ anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } }, hasWrites],
  };

  it('are all accepted', () => {
    for (const expr of [configWrites, dangerousOrRewrite, failureStreak, commitAfterWrites]) expect(checkExpression(expr).ok).toBe(true);
  });

  it('evaluate on realistic facts', () => {
    expect(result(configWrites, { 'session.writeTargets': 3, 'action.targets': ['src/config/app.json'] })).toBe('true');
    expect(result(configWrites, { 'session.writeTargets': 2, 'action.targets': ['src/config/app.json'] })).toBe('false');
    expect(result(configWrites, { 'session.writeTargets': 5, 'action.targets': UNKNOWN })).toBe('unknown');
    expect(result(dangerousOrRewrite, { 'action.bashRisk': 'normal', 'action.commandClasses': ['vcs_rewrite'] })).toBe('true');
    expect(result(dangerousOrRewrite, { 'action.bashRisk': 'normal', 'action.commandClasses': [] })).toBe('false');
    expect(result(dangerousOrRewrite, { 'action.bashRisk': 'dangerous' })).toBe('true');
    expect(result(failureStreak, { 'session.toolFailureStreak': 3 })).toBe('true');
    expect(result(commitAfterWrites, { 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': true })).toBe('true');
    expect(result(commitAfterWrites, { 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': false })).toBe('false');
  });
});
