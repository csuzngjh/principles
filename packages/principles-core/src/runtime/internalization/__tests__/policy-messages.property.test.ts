/**
 * Message_Renderer property (design.md Correctness Property 20).
 *
 * Property 20 (design.md): for any rule, evaluation result and registration
 * state, `renderBlockMessage` and `renderReminderMessage` stay within 3000
 * characters and always contain the state name, `messages.why`, at least one
 * trigger explanation, the title of every unmet act, the original text of every
 * unanswered question and the declare hint (when it is not null); when waivers
 * are allowed and remain they contain the waive hint and the remaining count;
 * and for any list of out-of-scope targets `renderScopeDriftMessage` lists at
 * most 5 of them and says how many were left out.
 *
 * Reading of the property for this renderer:
 * - Characters are counted with `string.length` (UTF-16 code units), the unit
 *   the renderer limits; emoji in the generated text count as two.
 * - "Title of every unmet act" is the act title in the block text. The reminder
 *   template (P-3b) names the acts, so for the reminder the act name is checked.
 * - The remaining waiver count is part of the block text only; the reminder
 *   template (P-3b) carries the waive command without a count.
 * - "Always contains" is asserted for inputs within the documented budget
 *   (label 40, why 300, question 200, commands about 120, file 100). Far beyond
 *   that budget the fixed parts can no longer all fit in 3000; the second
 *   property then asserts the length limit, the state name and `why` only.
 *
 * Expected values are written independently of the renderer: act wording comes
 * from the Act_Registry, trace explanations are produced next to each generated
 * leaf, and everything else is a plain `includes` check.
 *
 * Validates: Requirements 10.15
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { COGNITIVE_ACTS, type CognitiveActId, type PdLocale } from '../rule-policy/cognitive-acts.js';
import type { PolicyEvaluation } from '../rule-policy/policy-evaluator.js';
import { renderBlockMessage, renderReminderMessage, renderScopeDriftMessage, type PolicyMessageArgs } from '../rule-policy/policy-messages.js';
import {
  BEYOND_BUDGET,
  WITHIN_BUDGET,
  messageCaseArb,
  scopeCaseArb,
  type MessageCase,
} from './helpers/policy-messages-generators.js';

const NUM_RUNS = 400;
const LIMIT = 3000;
const FALLBACK_SESSION: Readonly<Record<PdLocale, string>> = {
  'zh-CN': 'PD 现在无法确定你的会话信息。请先在 PD Console 查看本会话状态。',
  en: 'PD cannot determine your session right now. Check this session in the PD Console first.',
};

function argsOf(c: MessageCase): PolicyMessageArgs {
  return { evaluation: c.evaluation, policy: c.policy, ctx: c.ctx, locale: c.ctx.locale };
}

function waiversAllowed(c: MessageCase): boolean {
  return c.ctx.enforcement.waiverQuota > 0 && c.ctx.waiversRemaining > 0 && c.ctx.waiveHint !== null;
}

function expectedWaiveHint(c: MessageCase): string {
  return (c.ctx.waiveHint ?? '').split('__RULE_ID__').join(c.ctx.ruleId ?? '');
}

/** The acts the reminder names: the unmet acts, or, when only questions are open, the acts that own them. */
function remindedActIds(c: MessageCase): readonly CognitiveActId[] {
  if (c.evaluation.missing.acts.length > 0) return c.evaluation.missing.acts;
  const open = new Set(c.evaluation.missing.customChecks);
  return c.policy.obligation.customChecks.filter((check) => open.has(check.id)).map((check) => check.act);
}

function unansweredQuestions(c: MessageCase): readonly { readonly id: string; readonly question: string }[] {
  const open = new Set(c.evaluation.missing.customChecks);
  return c.policy.obligation.customChecks.filter((check) => open.has(check.id));
}

function expectCommonParts(text: string, c: MessageCase): void {
  const { locale } = c.ctx;
  expect(text.length).toBeLessThanOrEqual(LIMIT);
  expect(text).toContain(c.policy.obligation.label);
  expect(text).toContain(c.policy.messages.why);
  expect(text).toContain(c.firstLine[locale]);
  for (const { id, question } of unansweredQuestions(c)) {
    expect(text).toContain(question);
    expect(text).toContain(`customAnswers.${id}`);
  }
  if (c.ctx.declareHint === null) expect(text).toContain(FALLBACK_SESSION[locale]);
  else expect(text).toContain(c.ctx.declareHint);
  if (waiversAllowed(c)) expect(text).toContain(expectedWaiveHint(c));
  else expect(text).not.toContain('WAIVE-');
}

function expectBlockParts(text: string, c: MessageCase): void {
  const { locale } = c.ctx;
  expectCommonParts(text, c);
  for (const id of c.evaluation.missing.acts) expect(text).toContain(COGNITIVE_ACTS[id].text[locale].title);
  const remaining = c.ctx.waiversRemaining;
  const phrase = locale === 'en' ? `(${remaining} left in this session)` : `（本会话还剩 ${remaining} 次）`;
  if (waiversAllowed(c)) expect(text).toContain(phrase);
  else expect(text).not.toContain(locale === 'en' ? 'left in this session' : '本会话还剩');
}

function expectReminderParts(text: string, c: MessageCase): void {
  const { locale } = c.ctx;
  expectCommonParts(text, c);
  for (const id of remindedActIds(c)) expect(text).toContain(COGNITIVE_ACTS[id].text[locale].name);
}

describe('Property 20: block and reminder text completeness and length', () => {
  it('Property 20: block text is at most 3000 characters and keeps every required part', () => {
    fc.assert(
      fc.property(messageCaseArb(WITHIN_BUDGET), (c) => {
        expectBlockParts(renderBlockMessage(argsOf(c)), c);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 20: reminder text is at most 3000 characters and keeps every required part', () => {
    fc.assert(
      fc.property(messageCaseArb(WITHIN_BUDGET), (c) => {
        expectReminderParts(renderReminderMessage(argsOf(c)), c);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 20: far beyond the documented budget both texts still fit in 3000 characters and keep the state name and why', () => {
    fc.assert(
      fc.property(messageCaseArb(BEYOND_BUDGET), (c) => {
        for (const text of [renderBlockMessage(argsOf(c)), renderReminderMessage(argsOf(c))]) {
          expect(text.length).toBeLessThanOrEqual(LIMIT);
          expect(text).toContain(c.policy.obligation.label);
          expect(text).toContain(c.policy.messages.why);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('Property 20: scope drift text', () => {
  it('Property 20: lists at most 5 out-of-scope targets and says how many were left out', () => {
    fc.assert(
      fc.property(scopeCaseArb(), (c) => {
        const evaluation: PolicyEvaluation = {
          conclusion: c.conclusion,
          exprResult: 'true',
          trace: { conditions: [], unknownFacts: [], notes: [] },
          missing: { acts: [], customChecks: [] },
          outOfScope: c.targets,
          reason: 'scope_drift',
          sinceAt: null,
          selfAssessmentMismatch: false,
        };
        const { locale } = c.ctx;
        const text = renderScopeDriftMessage({ evaluation, policy: c.policy, ctx: c.ctx, locale });
        const listed = text.split('\n').filter((line) => line.startsWith('- '));
        expect(listed).toEqual(c.targets.slice(0, 5).map((target) => `- ${target}`));
        const left = c.targets.length - 5;
        const more = locale === 'en' ? `...and ${left} more` : `……另有 ${left} 个`;
        if (left > 0) expect(text.split('\n')).toContain(more);
        else expect(text).not.toMatch(/\.\.\.and \d+ more|……另有 \d+ 个/);
        expect(text.length).toBeLessThanOrEqual(LIMIT);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
