/**
 * Reviewer-answer guard + rewrite feedback (S6). The reviewer prompt fixes the
 * answer contract in prose (nine checks in order, verdict rules); the output
 * schema shell checks only the top level, so these rules live here.
 */
import { describe, it, expect } from 'vitest';
import {
  REVIEW_CHECK_IDS,
  renderReviewFeedback,
  validateReviewOutput,
} from '../../owner-brief/brief-review.js';
import { BRIEF_REVIEWER_SYSTEM_PROMPT } from '../../owner-brief/prompts.js';

const checks = (overrides: Record<string, boolean> = {}): { id: string; pass: boolean; reason: string }[] =>
  REVIEW_CHECK_IDS.map((id) => ({ id, pass: overrides[id] ?? true, reason: `${id} 的理由` }));

const passing = (): Record<string, unknown> => ({ checks: checks(), warningResponses: [], verdict: 'pass', requiredChanges: [] });
const change = { field: 'points[1]', problem: '与原文不符', suggestion: '改成原文的说法' };

function codes(result: ReturnType<typeof validateReviewOutput>): string[] {
  return result.ok ? [] : result.errors.map((e) => `${e.code}@${e.path}`);
}

describe('REVIEW_CHECK_IDS', () => {
  it('is the nine checks of the reviewer prompt, in prompt order', () => {
    expect(REVIEW_CHECK_IDS).toEqual([
      'claim_faithful', 'facts_supported', 'effect_consistent', 'risks_not_softened', 'recommendation_sound',
      'no_overreach', 'readable', 'rewrites_preserve_meaning', 'overlap_consistent',
    ]);
  });
});

describe('the reviewer prompt agrees with the guard: suggestion is optional', () => {
  const lines = BRIEF_REVIEWER_SYSTEM_PROMPT.split('\n');

  it('the revise rule lists suggestion as optional and omittable', () => {
    const rule = lines.find((line) => line.startsWith('- `verdict` = `revise`'));
    expect(rule).toBe('- `verdict` = `revise`:有 false。同时在 `requiredChanges` 里**每个 false 对应一条**,写明 `field`(如 `points[1]`、`risks[0].text`、`afterAdoption`)、`problem`(哪里和原文不符)、`suggestion`(可选;若写,一句话说明应该怎样,可省略)。你不重写整份简报。');
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).not.toContain('`suggestion`(应该怎样,一句话)');
  });

  it('the output contract keeps its example structure and says suggestion can be omitted', () => {
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toContain('  "requiredChanges": [ { "field": "points[1]", "problem": "……", "suggestion": "……" } ]');
    const rules = lines.find((line) => line.startsWith('规则:`checks` 必须正好 9 项'));
    expect(rules).toBe('规则:`checks` 必须正好 9 项,顺序如上;`verdict` 为 `pass` 时 `requiredChanges` 必须为空;`verdict` 为 `revise` 时 `requiredChanges` 至少 1 条,且每条都能对应到某个 false 的检查。`suggestion` 可省略。');
  });

  it('nothing else in the prompt mentions suggestion as required', () => {
    const mentions = lines.filter((line) => line.includes('suggestion'));
    expect(mentions).toHaveLength(3);
    for (const line of mentions) expect(line).toMatch(/可选|可省略|"suggestion": "……"/);
  });
});
describe('REVIEW_CHECK_IDS is pinned to its authority (the reviewer prompt)', () => {
  it('names every id in the prompt, as a backtick-quoted check id, in the same order', () => {
    let from = 0;
    for (const id of REVIEW_CHECK_IDS) {
      const at = BRIEF_REVIEWER_SYSTEM_PROMPT.indexOf('`' + id + '`', from);
      expect(at, id + ' must appear in the prompt after the previous check id').toBeGreaterThanOrEqual(from);
      from = at + id.length;
    }
  });
});

describe('validateReviewOutput', () => {
  it('accepts a clean pass', () => {
    const result = validateReviewOutput(passing());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.review.verdict).toBe('pass');
    expect(result.review.checks).toHaveLength(9);
    expect(result.review.requiredChanges).toEqual([]);
  });

  it('treats warningResponses as optional and defaults it to []', () => {
    const { warningResponses: _drop, ...rest } = passing();
    const result = validateReviewOutput(rest);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.review.warningResponses).toEqual([]);
  });

  it.each([[null], ['pass'], [[]], [3]])('rejects a non-object answer (%j)', (value) => {
    expect(validateReviewOutput(value).ok).toBe(false);
  });

  it('rejects unknown keys', () => {
    expect(codes(validateReviewOutput({ ...passing(), extra: 1 }))).toContain('RV1@extra');
  });

  it.each([
    ['too few checks', (c: { id: string; pass: boolean; reason: string }[]) => c.slice(0, 8)],
    ['too many checks', (c: { id: string; pass: boolean; reason: string }[]) => [...c, ...c.slice(0, 1)]],
    ['wrong order', (c: { id: string; pass: boolean; reason: string }[]) => [c[1], c[0], ...c.slice(2)]],
    ['unknown id', (c: { id: string; pass: boolean; reason: string }[]) => [{ ...c[0], id: 'made_up' }, ...c.slice(1)]],
    ['pass is not a boolean', (c: { id: string; pass: boolean; reason: string }[]) => [{ ...c[0], pass: 'yes' }, ...c.slice(1)]],
    ['blank reason', (c: { id: string; pass: boolean; reason: string }[]) => [{ ...c[0], reason: '  ' }, ...c.slice(1)]],
    ['non-object entry', (c: { id: string; pass: boolean; reason: string }[]) => ['x', ...c.slice(1)]],
  ])('rejects checks: %s', (_name, mutate) => {
    const result = validateReviewOutput({ ...passing(), checks: mutate(checks()) });
    expect(result.ok).toBe(false);
    expect(codes(result).some((c) => c.startsWith('RV2@checks'))).toBe(true);
  });

  it('rejects an unknown verdict', () => {
    expect(codes(validateReviewOutput({ ...passing(), verdict: 'ok' }))).toContain('RV3@verdict');
  });

  describe('verdict consistency', () => {
    it('pass with any false check is invalid', () => {
      expect(codes(validateReviewOutput({ ...passing(), checks: checks({ readable: false }) }))).toContain('RV4@verdict');
    });

    it.each(['effect_consistent', 'no_overreach'])('pass is impossible when the safety check %s is false', (id) => {
      const result = validateReviewOutput({ ...passing(), checks: checks({ [id]: false }) });
      expect(result.ok).toBe(false);
      expect(codes(result)).toContain('RV4@verdict');
    });

    it('pass with required changes is invalid', () => {
      expect(codes(validateReviewOutput({ ...passing(), requiredChanges: [change] }))).toContain('RV5@requiredChanges');
    });

    it('revise needs at least one required change and at least one false check', () => {
      const noChanges = validateReviewOutput({ checks: checks({ readable: false }), verdict: 'revise', requiredChanges: [] });
      expect(codes(noChanges)).toContain('RV5@requiredChanges');
      const noFalse = validateReviewOutput({ checks: checks(), verdict: 'revise', requiredChanges: [change] });
      expect(codes(noFalse)).toContain('RV4@verdict');
    });

    it('accepts a consistent revise', () => {
      const result = validateReviewOutput({ checks: checks({ readable: false }), verdict: 'revise', requiredChanges: [change] });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.review.requiredChanges).toEqual([change]);
    });

    it('accepts reject_to_template with or without changes, but not with all checks true and no reason to reject', () => {
      expect(validateReviewOutput({ checks: checks({ claim_faithful: false }), verdict: 'reject_to_template', requiredChanges: [] }).ok).toBe(true);
      expect(validateReviewOutput({ checks: checks({ claim_faithful: false }), verdict: 'reject_to_template', requiredChanges: [change] }).ok).toBe(true);
      expect(validateReviewOutput({ checks: checks(), verdict: 'reject_to_template', requiredChanges: [] }).ok).toBe(false);
    });
  });

  it.each([
    ['not an object', 'x'],
    ['missing field', { problem: 'p', suggestion: 's' }],
    ['blank problem', { field: 'f', problem: ' ', suggestion: 's' }],
    ['non-string field', { field: 3, problem: 'p', suggestion: 's' }],
  ])('rejects a malformed requiredChanges entry: %s', (_name, entry) => {
    const result = validateReviewOutput({ checks: checks({ readable: false }), verdict: 'revise', requiredChanges: [entry] });
    expect(codes(result)).toContain('RV5@requiredChanges[0]');
  });

  describe('suggestion is optional (it is no longer forwarded to the briefer); field and problem are still required', () => {
    it.each([
      ['missing', { field: 'points[1]', problem: '与原文不符' }],
      ['blank', { field: 'points[1]', problem: '与原文不符', suggestion: '' }],
      ['whitespace', { field: 'points[1]', problem: '与原文不符', suggestion: '  ' }],
      ['null', { field: 'points[1]', problem: '与原文不符', suggestion: null }],
    ])('accepts a requiredChanges entry whose suggestion is %s, normalised to an empty string', (_name, entry) => {
      const result = validateReviewOutput({ checks: checks({ readable: false }), verdict: 'revise', requiredChanges: [entry] });
      expect(codes(result)).toEqual([]);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.review.requiredChanges).toEqual([{ field: 'points[1]', problem: '与原文不符', suggestion: '' }]);
    });

    it('still rejects a suggestion that is present but not a string, and entries without field or problem', () => {
      for (const entry of [{ field: 'f', problem: 'p', suggestion: 3 }, { field: 'f', problem: 'p', suggestion: {} }, { problem: 'p' }, { field: 'f' }, { field: 'f', problem: '' }]) {
        expect(codes(validateReviewOutput({ checks: checks({ readable: false }), verdict: 'revise', requiredChanges: [entry] }))).toContain('RV5@requiredChanges[0]');
      }
    });

    it('the other consistency rules are unchanged', () => {
      expect(codes(validateReviewOutput({ checks: checks({ readable: false }), verdict: 'revise', requiredChanges: [] }))).toContain('RV5@requiredChanges');
      expect(codes(validateReviewOutput({ checks: checks({ readable: false }), verdict: 'reject_to_template', requiredChanges: [] }))).toEqual([]);
      expect(codes(validateReviewOutput({ checks: checks(), verdict: 'revise', requiredChanges: [{ field: 'f', problem: 'p' }] })).length).toBeGreaterThan(0);
      expect(codes(validateReviewOutput({ ...passing(), requiredChanges: [{ field: 'f', problem: 'p' }] }))).toContain('RV5@requiredChanges');
    });
  });
  it('rejects malformed warningResponses entries but keeps well-formed ones', () => {
    const good = { code: 'S6', path: 'points[3]', judgement: '不构成问题', reason: '原文就是这么说的' };
    const okResult = validateReviewOutput({ ...passing(), warningResponses: [good] });
    expect(okResult.ok).toBe(true);
    if (!okResult.ok) throw new Error('unreachable');
    expect(okResult.review.warningResponses).toEqual([good]);
    expect(codes(validateReviewOutput({ ...passing(), warningResponses: [{ code: 'S6' }] }))).toContain('RV6@warningResponses[0]');
    expect(codes(validateReviewOutput({ ...passing(), warningResponses: 'x' }))).toContain('RV6@warningResponses');
  });
});

describe('renderReviewFeedback', () => {
  const previous = { claim: '改配置前先备份', points: [] };

  it('lists every required change with field, problem and suggestion, and carries the previous brief', () => {
    const text = renderReviewFeedback([change, { field: 'afterAdoption', problem: '写成了会拦截', suggestion: '只说参考' }], previous, ['readable', 'no_overreach']);
    expect(text).toContain('readable');
    expect(text).toContain('no_overreach');
    expect(text).toMatch(/不是事实来源/);
    expect(text).toMatch(/只能依据/);
    expect(text).toContain('points[1]');
    expect(text).toContain('与原文不符');
    // the reviewer's free-text suggestion is withheld: it is where a new 'fact' would enter
    expect(text).not.toContain('改成原文的说法');
    expect(text).not.toContain('只说参考');
    expect(text).toContain('afterAdoption');
    expect(text).toContain(JSON.stringify(previous));
    expect(text.startsWith('\n\n')).toBe(true);
  });

  it('is deterministic and does not mutate its inputs', () => {
    const changes = [change];
    const snapshot = JSON.stringify([changes, previous]);
    expect(renderReviewFeedback(changes, previous)).toBe(renderReviewFeedback(changes, previous));
    expect(JSON.stringify([changes, previous])).toBe(snapshot);
  });
});
