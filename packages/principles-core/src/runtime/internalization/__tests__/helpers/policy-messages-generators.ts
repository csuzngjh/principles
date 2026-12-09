/**
 * Generators for the Message_Renderer property test (Property 20).
 *
 * Lengths are counted in JavaScript `string.length` (UTF-16 code units), the
 * same unit the renderer limits. Texts use ordinary characters, CJK and emoji
 * (two units each) and never control characters, so the renderer's clean-up of
 * inserted text does not change them and "contains" checks stay exact.
 *
 * Nothing here calls the renderer. Each trace leaf comes with the line it must
 * be explained as, written out independently of `explainTrace`.
 */
import fc from 'fast-check';
import type { TraceLeaf } from '../../rule-policy/rule-expression.js';
import type { CognitiveActId, PdLocale } from '../../rule-policy/cognitive-acts.js';
import type { PolicyEvaluation, PolicyRenderContext } from '../../rule-policy/policy-evaluator.js';
import type { RulePolicyV2 } from '../../rule-policy/rule-policy.js';
import { ALL_ACTS, GENERAL, enforcementArb, policyArb } from './policy-evaluator-generators.js';

const CHARS: readonly string[] = [...'abcXYZ019 _-./:', '中', '文', '字', '😀', '🧪', 'é', '，', '。'];

/** Cut to at most `max` units without splitting a surrogate pair. */
function cutUnits(text: string, max: number): string {
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** 1 to `max` units of plain text (max must be at least 2). */
export function textArb(max: number): fc.Arbitrary<string> {
  return fc
    .array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: max })
    .map((chars) => cutUnits(chars.join(''), max));
}

// ─── Trace leaves with their expected explanation ─────────────────────────────

export interface LeafCase {
  readonly leaf: TraceLeaf;
  readonly line: Readonly<Record<PdLocale, string>>;
}

const OPS = ['==', '!=', '>', '>=', '<', '<='] as const;
const OP_ZH: Readonly<Record<(typeof OPS)[number], string>> = { '==': '等于', '!=': '不等于', '>': '大于', '>=': '不少于', '<': '小于', '<=': '不超过' };
const OP_EN: Readonly<Record<(typeof OPS)[number], string>> = {
  '==': 'equal to',
  '!=': 'not equal to',
  '>': 'greater than',
  '>=': 'at least',
  '<': 'less than',
  '<=': 'at most',
};

interface LeafBounds {
  readonly text: number;
}

function numberLeafArb(): fc.Arbitrary<LeafCase> {
  return fc.record({ op: fc.constantFrom(...OPS), value: fc.integer({ min: 0, max: 99999 }), limit: fc.integer({ min: 0, max: 99999 }) }).map(({ op, value, limit }) => ({
    leaf: {
      leaf: 'cmp',
      facts: [{ id: 'session.writeTargets', value }],
      detail: { kind: 'cmp', op, left: { fact: 'session.writeTargets' }, right: { const: limit } },
    },
    line: {
      'zh-CN': `本会话已修改文件数的下限为 ${value}（${OP_ZH[op]} ${limit}）`,
      en: `the lower bound on files modified in this session is ${value} (${OP_EN[op]} ${limit})`,
    },
  }));
}

function underLeafArb(bounds: LeafBounds): fc.Arbitrary<LeafCase> {
  return fc.record({ prefix: textArb(bounds.text), hits: fc.array(textArb(bounds.text), { minLength: 1, maxLength: 3 }) }).map(({ prefix, hits }) => ({
    leaf: {
      leaf: 'anyUnder',
      facts: [{ id: 'action.targets', value: hits }],
      detail: { kind: 'anyUnder', operand: { fact: 'action.targets' }, prefixes: [prefix], hits, hitPrefix: prefix },
    },
    line: {
      'zh-CN': `修改的文件中有位于 ${prefix} 下的：${hits.join('、')}`,
      en: `some changed files are under ${prefix}: ${hits.join(', ')}`,
    },
  }));
}

function riskLeafArb(): fc.Arbitrary<LeafCase> {
  return fc.boolean().map((negated) => ({
    leaf: {
      leaf: 'cmp',
      facts: [{ id: 'action.bashRisk', value: 'dangerous' }],
      detail: { kind: 'cmp', op: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } },
      ...(negated ? { negated: true as const } : {}),
    },
    line: {
      'zh-CN': `${negated ? '并非：' : ''}命令的风险等级是「高破坏性」`,
      en: `${negated ? 'not: ' : ''}risk level of the command is "dangerous"`,
    },
  }));
}

export function leafArb(bounds: LeafBounds): fc.Arbitrary<LeafCase> {
  return fc.oneof(numberLeafArb(), underLeafArb(bounds), riskLeafArb());
}

// ─── Policy, evaluation and context ───────────────────────────────────────────

export interface MessageBounds {
  readonly label: number;
  readonly why: number;
  readonly question: number;
  readonly hint: number;
  readonly file: number;
  readonly leafText: number;
}

/** The documented budget: with these sizes every part the renderer must keep fits into 3000 units. */
export const WITHIN_BUDGET: MessageBounds = { label: 40, why: 300, question: 200, hint: 120, file: 100, leafText: 90 };
/** Far beyond any validated input; only the length limit and the state name / why are asserted. */
export const BEYOND_BUDGET: MessageBounds = { label: 40, why: 300, question: 1500, hint: 2500, file: 1500, leafText: 1500 };

export interface MessageCase {
  readonly policy: RulePolicyV2;
  readonly evaluation: PolicyEvaluation;
  readonly ctx: PolicyRenderContext;
  /** Explanation of the first trace leaf, per locale. */
  readonly firstLine: Readonly<Record<PdLocale, string>>;
}

interface PolicyParts {
  readonly base: RulePolicyV2;
  readonly label: string;
  readonly why: string;
  readonly acts: readonly CognitiveActId[];
  readonly questions: readonly string[];
  readonly slots: readonly number[];
}

function policyOf(parts: PolicyParts): RulePolicyV2 {
  const { base, acts } = parts;
  const customChecks = parts.questions.map((question, index) => ({ id: `c${index}`, act: acts[(parts.slots[index] ?? 0) % acts.length] ?? 'clarify', question }));
  return { ...base, obligation: { ...base.obligation, label: parts.label, acts, customChecks }, messages: { why: parts.why } };
}

function messagePolicyArb(bounds: MessageBounds): fc.Arbitrary<RulePolicyV2> {
  return fc
    .record({
      base: policyArb(GENERAL),
      label: textArb(bounds.label),
      why: textArb(bounds.why),
      acts: fc.uniqueArray(fc.constantFrom(...ALL_ACTS), { minLength: 1, maxLength: 5 }),
      questions: fc.array(textArb(bounds.question), { maxLength: 3 }),
      slots: fc.array(fc.nat(4), { minLength: 3, maxLength: 3 }),
    })
    .map(policyOf);
}

function evaluationOf(parts: {
  readonly acts: readonly CognitiveActId[];
  readonly checks: readonly string[];
  readonly leaves: readonly LeafCase[];
  readonly conclusion: 'block' | 'remind';
}): PolicyEvaluation {
  return {
    conclusion: parts.conclusion,
    exprResult: 'true',
    trace: { conditions: parts.leaves.map((entry) => entry.leaf), unknownFacts: [], notes: [] },
    missing: { acts: parts.acts, customChecks: parts.checks },
    outOfScope: [],
    reason: 'obligation_unmet',
    sinceAt: null,
    selfAssessmentMismatch: false,
  };
}

function evaluationArb(policy: RulePolicyV2, bounds: MessageBounds): fc.Arbitrary<{ readonly evaluation: PolicyEvaluation; readonly firstLine: LeafCase['line'] }> {
  const ids = policy.obligation.customChecks.map((check) => check.id);
  return fc
    .record({
      acts: fc.oneof({ weight: 1, arbitrary: fc.constant(policy.obligation.acts) }, { weight: 2, arbitrary: fc.subarray([...policy.obligation.acts]) }),
      checks: fc.oneof({ weight: 2, arbitrary: fc.constant(ids) }, { weight: 1, arbitrary: fc.subarray(ids) }),
      leaves: fc.array(leafArb({ text: bounds.leafText }), { minLength: 1, maxLength: 3 }),
      conclusion: fc.constantFrom<'block' | 'remind'>('block', 'remind'),
    })
    .filter(({ acts, checks }) => acts.length + checks.length > 0)
    .map(({ acts, checks, leaves, conclusion }) => {
      const [first] = leaves;
      if (first === undefined) throw new Error('generator produced no trace leaf');
      return { firstLine: first.line, evaluation: evaluationOf({ acts, checks, leaves, conclusion }) };
    });
}


function contextArb(bounds: MessageBounds): fc.Arbitrary<PolicyRenderContext> {
  return fc
    .record({
      locale: fc.constantFrom<PdLocale>('zh-CN', 'en'),
      enforcement: enforcementArb,
      declareHint: fc.option(textArb(bounds.hint), { nil: null }),
      waiveHint: fc.option(textArb(bounds.hint).map((text) => cutUnits(`WAIVE-${text} __RULE_ID__`, bounds.hint)), { nil: null }),
      suggestedFile: fc.option(textArb(bounds.file), { nil: null }),
      waiversRemaining: fc.integer({ min: 0, max: 3 }),
      ruleId: textArb(20),
      remindersUsed: fc.integer({ min: 0, max: 5 }),
      scopeRevision: fc.option(fc.integer({ min: 1, max: 99 }), { nil: null }),
    });
}

/** A rule, an evaluation that blocks or reminds, and the context to render it in. */
export function messageCaseArb(bounds: MessageBounds): fc.Arbitrary<MessageCase> {
  return messagePolicyArb(bounds).chain((policy) =>
    fc.record({ evaluated: evaluationArb(policy, bounds), ctx: contextArb(bounds) }).map(({ evaluated, ctx }) => ({ policy, evaluation: evaluated.evaluation, ctx, firstLine: evaluated.firstLine })),
  );
}

// ─── Scope drift ──────────────────────────────────────────────────────────────

export interface ScopeCase {
  readonly policy: RulePolicyV2;
  readonly targets: readonly string[];
  readonly conclusion: 'block' | 'remind';
  readonly ctx: PolicyRenderContext;
}

/** 0 to 40 unique out-of-scope targets of 1 to 200 units each. */
export function scopeCaseArb(): fc.Arbitrary<ScopeCase> {
  const targets = fc
    .array(textArb(190), { maxLength: 40 })
    .map((items) => items.map((text, index) => `${index}/${text}`));
  return fc.record({ policy: messagePolicyArb(WITHIN_BUDGET), targets, conclusion: fc.constantFrom<'block' | 'remind'>('block', 'remind'), ctx: contextArb(WITHIN_BUDGET) });
}
