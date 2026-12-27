import { describe, expect, it } from 'vitest';
import {
  extractScopeInScope,
  isDeclarationFilePath,
  MODE_DECLARATION_MAX_BYTES,
  normalizePrincipleId,
  summarizeActIds,
  validateModeDeclarationV2,
  validateWaiverV1,
  type ModeDeclarationContext,
} from '../rule-policy/mode-declaration.js';

const ctx: ModeDeclarationContext = { projectRoot: '/work/proj', platform: 'linux', requiredCustomCheckIds: undefined };

const investigate = {
  findings: [{ fact: 'f', evidence: 'e', verified: true }],
  existing: ['x'],
  affected: ['y'],
};
const scope = { inScope: ['src/a.ts', 'docs'], outOfScope: ['everything else'] };

function emptyRequired(): Record<'clarify' | 'investigate' | 'weigh' | 'anticipate' | 'diagnose' | 'scope' | 'verify' | 'escalate', string[]> {
  return { clarify: [], investigate: [], weigh: [], anticipate: [], diagnose: [], scope: [], verify: [], escalate: [] };
}

const DEFAULT_BASIS = {
  principles: [{ principleId: 'p-1' }],
  rationale: 'Based on active workspace principles and current task scope.',
};

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    situation: { class: 'substantial', reason: 'multi-file change' },
    mode: 'plan',
    acts: { investigate },
    decisionBasis: DEFAULT_BASIS,
    ...overrides,
  };
}

function paths(value: unknown, c: ModeDeclarationContext = ctx): string[] {
  const outcome = validateModeDeclarationV2(value, c);
  return outcome.ok ? [] : outcome.errors.map((error) => error.path);
}

describe('validateModeDeclarationV2', () => {
  it('accepts a single-act V2 declaration and returns it unchanged', () => {
    const input = base();
    const outcome = validateModeDeclarationV2(input, ctx);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.declaration).toEqual(input);
  });

  it('accepts principles: [], overridden: true with conflictResolution, and readOnly: true without scope/escalate', () => {
    const emptyPrinciples = validateModeDeclarationV2(base({
      decisionBasis: { principles: [], rationale: 'No workspace principle directly applies here.' },
    }), ctx);
    expect(emptyPrinciples.ok).toBe(true);

    const overridden = validateModeDeclarationV2(base({
      decisionBasis: {
        principles: [{ principleId: 'p-1', overridden: true }, { principleId: 'p-2', overridden: false }],
        rationale: 'Owner explicitly instructed a narrower emergency hotfix.',
        conflictResolution: 'Deferred p-1 cleanup to a follow-up PR per Owner direction.',
      },
    }), ctx);
    expect(overridden.ok).toBe(true);

    const readOnly = validateModeDeclarationV2(base({
      mode: 'diagnose',
      acts: { diagnose: { symptom: 's', reproduction: 'r', hypotheses: [{ cause: 'c', check: 'k' }], nextStep: 'n' } },
      decisionBasis: { principles: [], rationale: 'Read-only investigation before any code edit.', readOnly: true },
    }), ctx);
    expect(readOnly.ok).toBe(true);
  });

  it('normalizes UUID principleIds to lowercase and rejects case-insensitive duplicates', () => {
    const upper = '123E4567-E89B-12D3-A456-426614174000';
    const lower = upper.toLowerCase();
    expect(normalizePrincipleId(`  ${upper}  `)).toBe(lower);
    expect(normalizePrincipleId('  custom-id  ')).toBe('custom-id');

    const normalized = validateModeDeclarationV2(base({
      decisionBasis: {
        principles: [{ principleId: `  ${upper}  ` }],
        rationale: 'Normalized UUID should be stored in lowercase.',
      },
    }), ctx);
    expect(normalized.ok).toBe(true);
    if (normalized.ok) expect(normalized.declaration.decisionBasis.principles).toEqual([{ principleId: lower }]);

    expect(paths(base({
      decisionBasis: {
        principles: [{ principleId: upper }, { principleId: lower }],
        rationale: 'Duplicate UUID in different casing must fail.',
      },
    }))).toEqual(['decisionBasis.principles[1].principleId']);

    const secretLikeId = 'sk-proj-secretDuplicateToken1234567890';
    const dupSecret = validateModeDeclarationV2(base({
      decisionBasis: {
        principles: [{ principleId: secretLikeId }, { principleId: `  ${secretLikeId}  ` }],
        rationale: 'Duplicate secret-like principleId must not echo raw input.',
      },
    }), ctx);
    expect(dupSecret.ok).toBe(false);
    if (!dupSecret.ok) {
      expect(dupSecret.errors).toEqual([{ path: 'decisionBasis.principles[1].principleId', message: 'duplicate principleId' }]);
      expect(JSON.stringify(dupSecret.errors)).not.toContain(secretLikeId);
    }
  });

  it('rejects missing decisionBasis, missing/short/long rationale, >8 principles, and invalid optional fields', () => {
    const { decisionBasis: _omitted, ...noBasis } = base();
    expect(paths(noBasis)).toContain('decisionBasis');
    expect(paths(base({ decisionBasis: { principles: [] } }))).toContain('decisionBasis.rationale');
    expect(paths(base({ decisionBasis: { principles: [], rationale: '   123456789   ' } }))).toEqual(['decisionBasis.rationale']);
    expect(paths(base({ decisionBasis: { principles: [], rationale: 'x'.repeat(10) } }))).toEqual([]);
    expect(paths(base({ decisionBasis: { principles: [], rationale: 'x'.repeat(500) } }))).toEqual([]);
    expect(paths(base({ decisionBasis: { principles: [], rationale: 'x'.repeat(501) } }))).toEqual(['decisionBasis.rationale']);

    const ninePrinciples = Array.from({ length: 9 }, (_, i) => ({ principleId: `p-${i}` }));
    expect(paths(base({ decisionBasis: { principles: ninePrinciples, rationale: 'Too many principles listed here.' } }))).toEqual(['decisionBasis.principles']);

    expect(paths(base({
      decisionBasis: {
        principles: [{ principleId: 'p-1', overridden: true }],
        rationale: 'Overriding a principle without conflictResolution.',
      },
    }))).toEqual(['decisionBasis.conflictResolution']);

    expect(paths(base({
      decisionBasis: {
        principles: [{ principleId: 'p-1' }],
        rationale: 'Optional conflictResolution must still be non-empty when present.',
        conflictResolution: '   ',
      },
    }))).toEqual(['decisionBasis.conflictResolution']);

    expect(paths(base({
      decisionBasis: {
        principles: [{ principleId: 'p-1', overridden: 'yes' }],
        rationale: 'Non-boolean overridden field must be rejected.',
      },
    }))).toEqual(['decisionBasis.principles[0].overridden']);

    expect(paths(base({
      decisionBasis: {
        principles: [{ principleId: 'p-1', extra: 1 }],
        rationale: 'Unknown nested field inside principle entry.',
      },
    }))).toEqual(['decisionBasis.principles[0].extra']);

    expect(paths(base({
      decisionBasis: {
        principles: [],
        rationale: 'Unknown field inside decisionBasis object.',
        unknownField: true,
      },
    }))).toEqual(['decisionBasis.unknownField']);
  });

  it('rejects readOnly: true when acts contains scope or escalate', () => {
    const escalate = { question: 'q', options: ['a'], recommendation: 'a', ifUndecided: 'stop' };
    expect(paths(base({
      acts: { scope },
      decisionBasis: { principles: [], rationale: 'Read-only conflicts with declared scope.', readOnly: true },
    }))).toEqual(['decisionBasis.readOnly']);
    expect(paths(base({
      acts: { escalate },
      decisionBasis: { principles: [], rationale: 'Read-only conflicts with escalate act.', readOnly: true },
    }))).toEqual(['decisionBasis.readOnly']);
  });

  it('rejects forbidden keys inside decisionBasis and decisionBasis.principles', () => {
    const badBasis = JSON.parse('{"version":2,"situation":{"class":"routine","reason":"r"},"mode":"m","acts":{"investigate":{"findings":[{"fact":"f","evidence":"e","verified":true}],"existing":[],"affected":[]}},"decisionBasis":{"__proto__":{},"principles":[],"rationale":"Valid rationale text here."}}');
    expect(paths(badBasis)).toContain('decisionBasis.__proto__');
    const badEntry = JSON.parse('{"version":2,"situation":{"class":"routine","reason":"r"},"mode":"m","acts":{"investigate":{"findings":[{"fact":"f","evidence":"e","verified":true}],"existing":[],"affected":[]}},"decisionBasis":{"principles":[{"__proto__":{},"principleId":"p-1"}],"rationale":"Valid rationale text here."}}');
    expect(paths(badEntry)).toContain('decisionBasis.principles[0].__proto__');
  });

  it('accepts several acts and reports them in registry order', () => {
    const outcome = validateModeDeclarationV2(base({ acts: { scope, investigate } }), ctx);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(summarizeActIds(outcome.declaration)).toEqual(['investigate', 'scope']);
  });

  it('accepts required customAnswers and rejects them when missing', () => {
    const c: ModeDeclarationContext = { ...ctx, requiredCustomCheckIds: { ...emptyRequired(), investigate: ['q1'] } };
    expect(validateModeDeclarationV2(base({ acts: { investigate: { ...investigate, customAnswers: { q1: 'answer' } } } }), c).ok).toBe(true);
    expect(paths(base(), c)).toEqual(['acts.investigate.customAnswers.q1']);
  });

  it('rejects a missing situation', () => {
    const { situation: _omitted, ...rest } = base();
    expect(paths(rest)).toContain('situation');
  });

  it('rejects an invalid situation class', () => {
    expect(paths(base({ situation: { class: 'urgent', reason: 'r' } }))).toEqual(['situation.class']);
  });

  it('rejects empty and oversized situation reason', () => {
    expect(paths(base({ situation: { class: 'routine', reason: '  ' } }))).toEqual(['situation.reason']);
    expect(paths(base({ situation: { class: 'routine', reason: 'x'.repeat(501) } }))).toEqual(['situation.reason']);
    expect(paths(base({ situation: { class: 'routine', reason: 'x'.repeat(500) } }))).toEqual([]);
  });

  it('rejects an oversized mode and a wrong version', () => {
    expect(paths(base({ mode: 'm'.repeat(41) }))).toEqual(['mode']);
    expect(paths(base({ mode: 'm'.repeat(40) }))).toEqual([]);
    expect(paths(base({ version: 1 }))).toEqual(['version']);
  });

  it('rejects empty acts and ids outside the registry, naming the key', () => {
    expect(paths(base({ acts: {} }))).toEqual(['acts']);
    expect(paths(base({ acts: { investigate, meditate: {} } }))).toEqual(['acts.meditate']);
  });

  it('prefixes act validation errors with acts.<id>.', () => {
    const bad = { ...investigate, findings: [{ fact: 'f', evidence: '', verified: true }] };
    expect(paths(base({ acts: { investigate: bad } }))).toEqual(['acts.investigate.findings[0].evidence']);
    expect(paths(base({ acts: { investigate: 'nope' } }))).toEqual(['acts.investigate']);
  });

  it('rejects unknown top-level fields', () => {
    expect(paths(base({ extra: 1 }))).toEqual(['extra']);
  });

  it('rejects own __proto__ keys at top level and inside acts', () => {
    expect(paths(JSON.parse('{"version":2,"__proto__":{},"situation":{"class":"routine","reason":"r"},"mode":"m","acts":{},"decisionBasis":{"principles":[],"rationale":"Valid rationale text here."}}'))).toContain('__proto__');
    const nested = JSON.parse('{"version":2,"situation":{"class":"routine","reason":"r"},"mode":"m","acts":{"__proto__":{}},"decisionBasis":{"principles":[],"rationale":"Valid rationale text here."}}');
    expect(paths(nested)).toContain('acts.__proto__');
  });

  it('rejects values over 32KB', () => {
    const big = { ...investigate, existing: Array.from({ length: 20 }, () => 'x'.repeat(500)) };
    const outcome = validateModeDeclarationV2(base({ acts: { investigate: big, scope: { ...scope, outOfScope: [] } }, pad: 'p'.repeat(MODE_DECLARATION_MAX_BYTES) }), ctx);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]?.message).toContain('32768');
  });

  it('rejects circular and non-serializable input with a reason', () => {
    const circular: Record<string, unknown> = base();
    circular.self = circular;
    const a = validateModeDeclarationV2(circular, ctx);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.errors[0]?.message).toContain('cannot be serialized');
    const b = validateModeDeclarationV2(base({ mode: 10n }), ctx);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.errors[0]?.message).toContain('cannot be serialized');
  });

  it('rejects non-objects', () => {
    expect(paths(null)).toEqual(['$']);
    expect(paths([])).toEqual(['$']);
  });
});

describe('validateWaiverV1', () => {
  const reason = (n: number): string => 'r'.repeat(n);

  it('enforces reason length 20..1000', () => {
    expect(validateWaiverV1({ ruleId: 'r1', reason: reason(19) }).ok).toBe(false);
    expect(validateWaiverV1({ ruleId: 'r1', reason: reason(20) }).ok).toBe(true);
    expect(validateWaiverV1({ ruleId: 'r1', reason: reason(1000) }).ok).toBe(true);
    expect(validateWaiverV1({ ruleId: 'r1', reason: reason(1001) }).ok).toBe(false);
  });

  it('counts trimmed length and returns the trimmed reason', () => {
    expect(validateWaiverV1({ ruleId: 'r1', reason: `   ${reason(19)}   ` }).ok).toBe(false);
    const outcome = validateWaiverV1({ ruleId: 'r1', reason: `  ${reason(20)}  ` });
    expect(outcome.ok && outcome.waiver.reason).toBe(reason(20));
  });

  it('validates ruleId charset and length', () => {
    expect(validateWaiverV1({ ruleId: 'a b', reason: reason(20) }).ok).toBe(false);
    expect(validateWaiverV1({ ruleId: '', reason: reason(20) }).ok).toBe(false);
    expect(validateWaiverV1({ ruleId: 'a'.repeat(201), reason: reason(20) }).ok).toBe(false);
    expect(validateWaiverV1({ ruleId: 'rule.v1:x_y-2', reason: reason(20) }).ok).toBe(true);
  });

  it('rejects unknown fields, missing fields and non-objects', () => {
    const extra = validateWaiverV1({ ruleId: 'r', reason: reason(20), x: 1 });
    expect(!extra.ok && extra.errors.map((e) => e.path)).toEqual(['x']);
    const missing = validateWaiverV1({});
    expect(!missing.ok && missing.errors.map((e) => e.path)).toEqual(['ruleId', 'reason']);
    expect(validateWaiverV1('x').ok).toBe(false);
  });
});

describe('extractScopeInScope', () => {
  it('returns inScope when the scope act is present and null otherwise', () => {
    const withScope = validateModeDeclarationV2(base({ acts: { scope } }), ctx);
    expect(withScope.ok && extractScopeInScope(withScope.declaration)).toEqual(['src/a.ts', 'docs']);
    const without = validateModeDeclarationV2(base(), ctx);
    expect(without.ok && extractScopeInScope(without.declaration)).toBeNull();
  });
});

describe('isDeclarationFilePath', () => {
  const posix = (file: string): boolean => isDeclarationFilePath(file, '/work/proj', 'linux');
  const win = (file: string): boolean => isDeclarationFilePath(file, 'C:\\Work\\Proj', 'win32');

  it('accepts .json files below .principles/modes, including subdirectories', () => {
    expect(posix('/work/proj/.principles/modes/a.json')).toBe(true);
    expect(posix('/work/proj/.principles/modes/sub/a.json')).toBe(true);
  });

  it('rejects the directory itself, sibling prefixes, wrong extensions and escapes', () => {
    expect(posix('/work/proj/.principles/modes')).toBe(false);
    expect(posix('/work/proj/.principles/modes-x/a.json')).toBe(false);
    expect(posix('/work/proj/.principles/modes/a.txt')).toBe(false);
    expect(posix('/work/proj/.principles/modes/a')).toBe(false);
    expect(posix('/work/proj/.principles/modes/../a.json')).toBe(false);
    expect(posix('/work/other/.principles/modes/a.json')).toBe(false);
    expect(posix('.principles/modes/a.json')).toBe(false);
  });

  it('treats the extension case-sensitively on posix and case-insensitively on win32', () => {
    expect(posix('/work/proj/.principles/modes/a.JSON')).toBe(false);
    expect(win('c:\\work\\proj\\.PRINCIPLES\\Modes\\a.JSON')).toBe(true);
    expect(win('C:/Work/Proj/.principles/modes/sub\\a.json')).toBe(true);
    expect(win('D:\\Work\\Proj\\.principles\\modes\\a.json')).toBe(false);
  });
});
