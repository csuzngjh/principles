/**
 * Message_Renderer examples (Requirement 9.6, 10.15, 13.3; design.md section 12
 * and prompts P-1, P-3, P-3b, P-4, P-9). Length and completeness properties are
 * in `policy-messages.property.test.ts` (Property 20).
 *
 * The first lines of the P-3 / P-3b / P-4 texts are copied below as literals on
 * purpose: the spec lives outside the repository, so any wording change has to
 * edit this file too and therefore pass review. The snapshots pin the full text.
 */
import { describe, expect, it } from 'vitest';
import { COGNITIVE_ACTS, STATE_PRESETS, type CognitiveActId, type PdLocale } from '../rule-policy/cognitive-acts.js';
import {
  MAX_MESSAGE_CHARS,
  createPolicyMessageRenderer,
  explainExpression,
  explainTrace,
  renderBlockMessage,
  renderReminderMessage,
  renderScopeDriftMessage,
  renderSituationGuidance,
  type PolicyMessageArgs,
} from '../rule-policy/policy-messages.js';
import {
  evaluatePolicy,
  toRuleHostResult,
  type PolicyEvaluation,
  type PolicyEvaluationRequest,
  type PolicyRenderContext,
} from '../rule-policy/policy-evaluator.js';
import { evaluateExpression, type Expr, type ExprFacts, type HistoryRow } from '../rule-policy/rule-expression.js';
import type { CustomCheck, RulePolicyV2 } from '../rule-policy/rule-policy.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const TRIGGER: Expr = {
  and: [
    { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
    { anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] },
  ],
};
const TRIGGER_FACTS: ExprFacts = { 'session.writeTargets': 4, 'action.targets': ['src/a.ts', 'src/b.ts'] };
const CHECKS: readonly CustomCheck[] = [
  { id: 'c0', act: 'investigate', question: 'Which callers did you read?' },
  { id: 'c1', act: 'scope', question: 'What is out of scope?' },
];
const DECLARE = 'pd mode declare --session s1 --file .principles/modes/s1.json';
/** The token host-runtime writes where the blocked rule's id goes, and the file it names for the reason (both plain text in every shell, RulePolicy audit R1). */
const WAIVE = 'pd mode waive --rule __RULE_ID__ --reason-file ".principles/modes/waive-s1.txt"';
const FILE = '.principles/modes/s1.json';

function makePolicy(over: { label?: string; acts?: readonly CognitiveActId[]; checks?: readonly CustomCheck[]; why?: string } = {}): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-5',
    appliesTo: ['write'],
    trigger: TRIGGER,
    obligation: {
      label: over.label ?? 'Large change',
      acts: over.acts ?? ['investigate', 'scope'],
      customChecks: over.checks ?? [],
      freshAfter: 'session',
      scope: { enforce: true },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: over.why ?? 'Large edits need a look at the surroundings first.' },
    tests: [],
  };
}

function makeEvaluation(over: Partial<PolicyEvaluation> = {}): PolicyEvaluation {
  return {
    conclusion: 'block',
    exprResult: 'true',
    trace: evaluateExpression(TRIGGER, TRIGGER_FACTS).trace,
    missing: { acts: ['investigate', 'scope'], customChecks: [] },
    outOfScope: [],
    reason: 'obligation_unmet',
    sinceAt: null,
    selfAssessmentMismatch: false,
    ...over,
  };
}

function makeCtx(over: Partial<PolicyRenderContext> = {}): PolicyRenderContext {
  return {
    locale: 'en',
    enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    declareHint: DECLARE,
    waiveHint: WAIVE,
    suggestedFile: FILE,
    waiversRemaining: 1,
    ruleId: 'rule-1',
    remindersUsed: 0,
    scopeRevision: 2,
    ...over,
  };
}

function args(locale: PdLocale, over: { policy?: RulePolicyV2; evaluation?: PolicyEvaluation; ctx?: Partial<PolicyRenderContext> } = {}): PolicyMessageArgs {
  return {
    evaluation: over.evaluation ?? makeEvaluation(),
    policy: over.policy ?? makePolicy({ label: locale === 'en' ? 'Large change' : '大改动前先摸清现状', checks: CHECKS }),
    ctx: makeCtx({ locale, ...over.ctx }),
    locale,
  };
}

const ZH: PdLocale = 'zh-CN';
const EN: PdLocale = 'en';
const title = (id: CognitiveActId, locale: PdLocale): string => COGNITIVE_ACTS[id].text[locale].title;
const name = (id: CognitiveActId, locale: PdLocale): string => COGNITIVE_ACTS[id].text[locale].name;
const linesOf = (text: string): string[] => text.split('\n');

// ─── P-3 block text ───────────────────────────────────────────────────────────

describe('renderBlockMessage (P-3)', () => {
  it('starts with the verbatim first line of the Chinese and English templates', () => {
    expect(renderBlockMessage(args(ZH, { policy: makePolicy({ label: '大改动' }) })).startsWith('[PD 规则] 继续这个动作之前，需要先进入「大改动」状态。\n原因：')).toBe(true);
    expect(renderBlockMessage(args(EN, { policy: makePolicy({ label: 'Large change' }) })).startsWith('[PD rule] Before you continue with this action, enter the "Large change" state.\nWhy: ')).toBe(true);
  });

  it('renders the full Chinese text (snapshot)', () => {
    const evaluation = makeEvaluation({ missing: { acts: ['investigate', 'escalate'], customChecks: ['c0'] } });
    const policy = makePolicy({ label: '大改动前先摸清现状', acts: ['investigate', 'escalate'], checks: CHECKS, why: '大改动之前要先看清周围的代码。' });
    expect(renderBlockMessage(args(ZH, { evaluation, policy }))).toMatchSnapshot();
  });

  it('renders the full English text (snapshot)', () => {
    const evaluation = makeEvaluation({ missing: { acts: ['investigate', 'escalate'], customChecks: ['c0'] } });
    const policy = makePolicy({ acts: ['investigate', 'escalate'], checks: CHECKS });
    expect(renderBlockMessage(args(EN, { evaluation, policy }))).toMatchSnapshot();
  });

  it('keeps the canonical two-act block texts at the full level, so both do-not lists survive the decisionBasis skeleton', () => {
    // The decisionBasis skeleton must not push a normal-size text onto the first shortening
    // step: that step drops every act's do-not list, including "Treat a user's "go ahead" as
    // approval for this step" (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 NG6). The snapshots pin
    // the wording; this pins the level the canonical text is rendered at.
    const evaluation = makeEvaluation({ missing: { acts: ['investigate', 'escalate'], customChecks: ['c0'] } });
    const zh = renderBlockMessage(args(ZH, { evaluation, policy: makePolicy({ label: '大改动前先摸清现状', acts: ['investigate', 'escalate'], checks: CHECKS, why: '大改动之前要先看清周围的代码。' }) }));
    const en = renderBlockMessage(args(EN, { evaluation, policy: makePolicy({ acts: ['investigate', 'escalate'], checks: CHECKS }) }));
    expect(zh.match(/不要：/g)).toHaveLength(2);
    expect(en.match(/Don't:/g)).toHaveLength(2);
    expect(en).toContain("Treat a user's \"go ahead\" as approval for this step.");
    expect(en).toContain('Change code while investigating.');
    expect(en).toContain('"decisionBasis": {');
  });

  it('shows the trigger explanation (at most 3 lines), the missing act titles and the declare command', () => {
    const text = renderBlockMessage(args(EN));
    expect(text).toContain('What triggered this:\n- the lower bound on files modified in this session is 4 (at least 3)\n- some changed files are under src/: src/a.ts, src/b.ts');
    expect(text).toContain(`Steps still missing:\n- ${title('investigate', EN)}\n- ${title('scope', EN)}`);
    expect(text).toContain(`3. Run: ${DECLARE}`);
    expect(text).toContain(`2. Write the output to ${FILE} (this directory is never blocked), in this format:`);
  });

  it('lists each unanswered follow-up question with its act name and answer key, and only then', () => {
    const withQuestions = renderBlockMessage(args(EN, { evaluation: makeEvaluation({ missing: { acts: ['investigate'], customChecks: ['c0', 'c1'] } }) }));
    expect(withQuestions).toContain('This rule also asks you to answer:');
    expect(withQuestions).toContain("- [Investigate] Which callers did you read? (answer in customAnswers.c0 of that step's output)");
    expect(withQuestions).toContain("- [Scope] What is out of scope? (answer in customAnswers.c1 of that step's output)");
    expect(renderBlockMessage(args(ZH, { evaluation: makeEvaluation({ missing: { acts: ['investigate'], customChecks: ['c0'] } }) }))).toContain(
      '- 〔调查〕Which callers did you read?（在该动作产出的 customAnswers.c0 中回答）',
    );
    expect(renderBlockMessage(args(EN))).not.toContain('This rule also asks you to answer:');
  });

  it('puts customAnswers in the declaration skeleton of the act that owns the question, even when that act is no longer missing', () => {
    const text = renderBlockMessage(args(EN, { evaluation: makeEvaluation({ missing: { acts: ['scope'], customChecks: ['c0'] } }) }));
    const skeleton = JSON.parse(text.slice(text.indexOf('{\n'), text.indexOf('\n}\n') + 2)) as { mode: string; acts: Record<string, { customAnswers?: Record<string, string> }> };
    expect(skeleton.mode).toBe('Large change');
    expect((skeleton as { version?: unknown }).version).toBe(2);
    expect((skeleton as { decisionBasis?: unknown }).decisionBasis).toEqual({
      principles: [{ principleId: '<id>' }],
      rationale: '<10-500 chars>',
    });
    expect(Object.keys(skeleton.acts)).toEqual(['investigate', 'scope']);
    expect(skeleton.acts.investigate?.customAnswers).toEqual({ c0: '...' });
    expect(skeleton.acts.scope?.customAnswers).toBeUndefined();
    expect(text).not.toContain(`[${name('investigate', EN)}]\nDo:`);
  });

  it('adds the waiver paragraph only when waivers are allowed and remain, with the blocked rule id replacing the token', () => {
    const allowed = renderBlockMessage(args(EN, { ctx: { waiversRemaining: 2 } }));
    // The reason is written into the file the command names: free text never travels on a command line.
    expect(allowed).toContain('you may skip it once (2 left in this session). Write your reason (20 to 1000 characters) into the file the --reason-file option below names (this directory is never blocked), then run:\npd mode waive --rule rule-1 --reason-file ".principles/modes/waive-s1.txt"\nThe Owner will review your reason.');
    expect(renderBlockMessage(args(ZH, { ctx: { waiversRemaining: 2 } }))).toContain('可以跳过一次（本会话还剩 2 次）。先把理由（20 到 1000 个字符）写进下面命令里 --reason-file 指向的文件（这个目录不会被拦截），再运行：\npd mode waive --rule rule-1 --reason-file ".principles/modes/waive-s1.txt"\n理由会交给 Owner 审阅。');
    const noQuota = renderBlockMessage(args(EN, { ctx: { enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 }, waiversRemaining: 0 } }));
    const noneLeft = renderBlockMessage(args(EN, { ctx: { waiversRemaining: 0 } }));
    const noHint = renderBlockMessage(args(EN, { ctx: { waiveHint: null } }));
    for (const text of [noQuota, noneLeft, noHint]) expect(text).not.toContain('skip it once');
    expect(noQuota).not.toContain('pd mode waive');
  });

  it('falls back to the fixed sentence for step 3 when there is no declare command', () => {
    expect(renderBlockMessage(args(EN, { ctx: { declareHint: null } }))).toContain('3. PD cannot determine your session right now. Check this session in the PD Console first.');
    expect(renderBlockMessage(args(ZH, { ctx: { declareHint: null } }))).toContain('3. PD 现在无法确定你的会话信息。请先在 PD Console 查看本会话状态。');
  });

  it('names the directory in general terms when there is no suggested file', () => {
    expect(renderBlockMessage(args(EN, { ctx: { suggestedFile: null } }))).toContain('2. Write the output to a JSON file under .principles/modes/ (this directory');
  });

  it('gives each missing act a do / do-not block, and escalate carries its fixed note', () => {
    const text = renderBlockMessage(args(EN, { evaluation: makeEvaluation({ missing: { acts: ['investigate', 'escalate'], customChecks: [] } }) }));
    const investigate = COGNITIVE_ACTS.investigate.text.en;
    expect(text).toContain(`[${investigate.name}]\nDo:\n${investigate.doList.map((item) => `- ${item}`).join('\n')}\nDon't:\n${investigate.dontList.map((item) => `- ${item}`).join('\n')}`);
    expect(text).toContain(COGNITIVE_ACTS.escalate.text.en.fixedNote);
    expect(renderBlockMessage(args(ZH, { evaluation: makeEvaluation({ missing: { acts: ['escalate'], customChecks: [] } }) }))).toContain(COGNITIVE_ACTS.escalate.text['zh-CN'].fixedNote);
  });

  it('writes only act wording that the registry holds (single source)', () => {
    const text = renderBlockMessage(args(ZH));
    for (const id of ['investigate', 'scope'] as const) expect(text).toContain(title(id, ZH));
    for (const id of ['clarify', 'weigh', 'verify', 'escalate'] as const) expect(text).not.toContain(title(id, ZH));
  });
});

// ─── Shortening order ─────────────────────────────────────────────────────────

describe('length limit and shortening order (design section 12)', () => {
  const FIVE: readonly CognitiveActId[] = ['clarify', 'investigate', 'weigh', 'anticipate', 'escalate'];
  const bigArgs = (): PolicyMessageArgs =>
    args(EN, { policy: makePolicy({ acts: FIVE }), evaluation: makeEvaluation({ missing: { acts: FIVE, customChecks: [] } }) });

  it('five missing acts exceed the limit at full length: the act details outside the skeleton go, the skeleton and the titles stay', () => {
    const text = renderBlockMessage(bigArgs());
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(text).not.toContain("Don't:");
    expect(text).not.toContain('Do:');
    expect(text).not.toContain(COGNITIVE_ACTS.escalate.text.en.fixedNote);
    expect(text).toContain(`"${Object.keys(COGNITIVE_ACTS.clarify.outputSkeleton.en)[0]}": `);
    for (const id of FIVE) expect(text).toContain(title(id, EN));
  });

  it('shortens in the design order as the text grows: do-not lists, then the other act details, then trigger lines 3+', () => {
    const { trace } = evaluateExpression(
      {
        and: [
          { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
          { anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] },
          { fact: 'session.hasWrites' },
        ],
      },
      { ...TRIGGER_FACTS, 'session.hasWrites': true },
    );
    const triggerLines = (text: string): number => {
      const lines = linesOf(text);
      const start = lines.findIndex((line) => line === 'What triggered this:' || line === '为什么这次触发：');
      const end = lines.findIndex((line) => line === 'Steps still missing:' || line === '还缺这些步骤：');
      return end - start - 1;
    };
    const levelOf = (text: string): number => {
      if (/Don't:|不要：/.test(text)) return 0;
      if (/Do:|要做：/.test(text)) return 1;
      return triggerLines(text) >= 3 ? 2 : 3;
    };
    for (const locale of [ZH, EN]) {
      for (const n of [1, 2, 3]) {
        const acts = FIVE.slice(0, n);
        let previous = 0;
        for (let pad = 0; pad <= 2400; pad += 60) {
          const text = renderBlockMessage({
            policy: makePolicy({ acts }),
            evaluation: makeEvaluation({ trace, missing: { acts, customChecks: [] } }),
            ctx: makeCtx({ locale, declareHint: `pd mode declare ${'d'.repeat(pad)}` }),
            locale,
          });
          const level = levelOf(text);
          expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
          expect(level, `${locale} ${n} acts pad ${pad}`).toBeGreaterThanOrEqual(previous);
          previous = level;
        }
        expect(previous, `${locale} ${n} acts reach the last steps`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('all 5 preset modes stay within MAX_MESSAGE_CHARS and emit valid V2 decisionBasis skeletons across full, fields, and keys levels', () => {
    const extractSkeleton = (text: string): { version: number; decisionBasis: Record<string, unknown> } => {
      const marker = text.indexOf('2. Write the output to') >= 0 ? '2. Write the output to' : '2. 把产出写进';
      const start = text.indexOf('{', text.indexOf(marker));
      const end = text.indexOf('\n3.', start);
      return JSON.parse(text.slice(start, end)) as { version: number; decisionBasis: Record<string, unknown> };
    };
    const levelFromBasis = (basis: Record<string, unknown>): 'full' | 'fields' | 'keys' => {
      if (Object.keys(basis).length === 0) return 'keys';
      return Array.isArray(basis.principles) && basis.principles.length === 0 ? 'fields' : 'full';
    };

    const seenLevels = new Set<'full' | 'fields' | 'keys'>();
    for (const preset of Object.values(STATE_PRESETS)) {
      for (const locale of [ZH, EN] as const) {
        const policy = makePolicy({ label: preset.name[locale], acts: preset.acts });
        const evaluation = makeEvaluation({ missing: { acts: preset.acts, customChecks: [] } });
        const normal = renderBlockMessage(args(locale, { policy, evaluation }));
        expect(normal.length, `${preset.id} ${locale} normal`).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
        const normalSkeleton = extractSkeleton(normal);
        expect(normalSkeleton.version).toBe(2);
        expect(normalSkeleton.decisionBasis).toBeDefined();
        seenLevels.add(levelFromBasis(normalSkeleton.decisionBasis));

        for (let pad = 200; pad <= 2400; pad += 100) {
          const reduced = renderBlockMessage(args(locale, {
            policy,
            evaluation,
            ctx: { declareHint: `pd mode declare ${'d'.repeat(pad)}` },
          }));
          expect(reduced.length, `${preset.id} ${locale} pad ${pad}`).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
          const skeleton = extractSkeleton(reduced);
          expect(skeleton.version).toBe(2);
          expect(skeleton.decisionBasis).toBeDefined();
          const lvl = levelFromBasis(skeleton.decisionBasis);
          if (lvl === 'full') {
            expect(skeleton.decisionBasis).toEqual({
              principles: [{ principleId: '<id>' }],
              rationale: '<10-500 chars>',
            });
          } else if (lvl === 'fields') {
            expect(skeleton.decisionBasis).toEqual({ principles: [], rationale: '...' });
          } else {
            expect(skeleton.decisionBasis).toEqual({});
          }
          seenLevels.add(lvl);
        }
      }
    }
    expect(seenLevels).toEqual(new Set(['full', 'fields', 'keys']));
  });

  it('keeps every required part when the text is shortened as far as it can be', () => {
    const many: CustomCheck[] = [0, 1, 2].map((i) => ({ id: `c${i}`, act: FIVE[i] ?? 'clarify', question: `question ${i} ${'q'.repeat(190)}` }));
    const policy = makePolicy({ acts: FIVE, checks: many, why: 'w'.repeat(300), label: 'L'.repeat(40) });
    const text = renderBlockMessage({
      policy,
      evaluation: makeEvaluation({ missing: { acts: FIVE, customChecks: ['c0', 'c1', 'c2'] } }),
      ctx: makeCtx({ declareHint: `pd mode declare ${'d'.repeat(150)}`, waiveHint: `pd mode waive ${'e'.repeat(150)}`, suggestedFile: `${'f'.repeat(110)}.json`, waiversRemaining: 3 }),
      locale: EN,
    });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    for (const id of FIVE) expect(text).toContain(title(id, EN));
    for (const check of many) expect(text).toContain(check.question);
    expect(text).toContain('d'.repeat(150));
    expect(text).toContain('e'.repeat(150));
    expect(text).toContain('w'.repeat(300));
    expect(text).toContain('(3 left in this session)');
  });

  it('cuts the longest inserted string other than why, with an ellipsis, when the fixed parts alone are too long', () => {
    const text = renderBlockMessage({
      ...args(EN),
      ctx: makeCtx({ declareHint: `pd mode declare ${'d'.repeat(4000)}`, suggestedFile: 's'.repeat(300) }),
    });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(text).toContain('Large edits need a look at the surroundings first.');
    expect(text).toContain('pd mode declare ddd');
    expect(text).toContain('…');
  });

  it('never exceeds the limit even when why and the question are absurdly long', () => {
    const policy = makePolicy({ why: 'w'.repeat(5000), checks: [{ id: 'c0', act: 'investigate', question: 'q'.repeat(5000) }] });
    const text = renderBlockMessage({ ...args(ZH, { policy }), evaluation: makeEvaluation({ missing: { acts: ['investigate'], customChecks: ['c0'] } }) });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(text.startsWith('[PD 规则] 继续这个动作之前，需要先进入「Large change」状态。')).toBe(true);
  });

  it('does not split an emoji when it cuts', () => {
    const text = renderBlockMessage({ ...args(EN), ctx: makeCtx({ declareHint: `pd ${'😀'.repeat(3000)}` }) });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

// ─── P-3b reminder ────────────────────────────────────────────────────────────

describe('renderReminderMessage (P-3b)', () => {
  const remind = (over: Parameters<typeof args>[1] = {}): PolicyMessageArgs => {
    const base = args(EN, { evaluation: makeEvaluation({ conclusion: 'remind' }), ...over });
    return base;
  };

  it('starts with the verbatim first line of the Chinese and English templates', () => {
    expect(renderReminderMessage(args(ZH, { policy: makePolicy({ label: '大改动' }) })).startsWith('[PD 提醒] 这个动作已放行，但按规则「大改动」，你现在应该先完成：调查、收敛。\n原因：')).toBe(true);
    expect(renderReminderMessage(args(EN)).startsWith('[PD reminder] This action was allowed, but under the rule "Large change" you should first complete: Investigate, Scope.\nWhy: ')).toBe(true);
  });

  it('renders the full text in both languages (snapshots)', () => {
    const ctx = { enforcement: { start: 'remind' as const, escalateAfterReminders: 3, waiverQuota: 1 }, remindersUsed: 1 };
    expect(renderReminderMessage(args(ZH, { ctx, policy: makePolicy({ label: '大改动', checks: CHECKS }), evaluation: makeEvaluation({ missing: { acts: ['investigate'], customChecks: ['c0'] } }) }))).toMatchSnapshot();
    expect(renderReminderMessage(args(EN, { ctx, evaluation: makeEvaluation({ missing: { acts: ['investigate'], customChecks: ['c0'] } }), policy: makePolicy({ checks: CHECKS }) }))).toMatchSnapshot();
  });

  it('shows only the first trigger line and the declare command', () => {
    const text = renderReminderMessage(remind());
    expect(text).toContain('What triggered this: the lower bound on files modified in this session is 4 (at least 3)');
    expect(text).not.toContain('some changed files are under');
    expect(text).toContain(`When done, write the output to ${FILE} and run: ${DECLARE}`);
  });

  it('counts the reminders left before the block tier, and says nothing when the rule does not escalate', () => {
    const enforcement = (n: number | null) => ({ start: 'remind' as const, escalateAfterReminders: n, waiverQuota: 1 });
    expect(renderReminderMessage(remind({ ctx: { enforcement: enforcement(3), remindersUsed: 0 } }))).toContain('after 2 more reminder(s) the next such action will be blocked.');
    expect(renderReminderMessage(remind({ ctx: { enforcement: enforcement(3), remindersUsed: 2 } }))).toContain('after 0 more reminder(s)');
    expect(renderReminderMessage(args(ZH, { ctx: { enforcement: enforcement(2), remindersUsed: 0 } }))).toContain('如果继续不处理，再提醒 1 次后，下一次同类动作会被拦下。');
    expect(renderReminderMessage(remind({ ctx: { enforcement: enforcement(null) } }))).not.toContain('more reminder');
  });

  it('adds the waiver line only when waivers are allowed and remain', () => {
    expect(renderReminderMessage(remind())).toContain('If this reminder does not apply, you may waive it: write your reason (20 to 1000 characters) into the file the --reason-file option names, then run: pd mode waive --rule rule-1 --reason-file ".principles/modes/waive-s1.txt"');
    expect(renderReminderMessage(remind({ ctx: { waiversRemaining: 0 } }))).not.toContain('does not apply');
  });

  it('lists unanswered follow-up questions (an addition to P-3b so the host can answer at the first attempt)', () => {
    const text = renderReminderMessage(args(EN, { evaluation: makeEvaluation({ missing: { acts: [], customChecks: ['c1'] } }) }));
    expect(text).toContain("- [Scope] What is out of scope? (answer in customAnswers.c1 of that step's output)");
    expect(text).toContain('you should first complete: Scope.');
  });

  it('falls back to the fixed sentence when there is no declare command', () => {
    expect(renderReminderMessage(args(EN, { ctx: { declareHint: null } }))).toContain(`When done, write the output to ${FILE}. PD cannot determine your session right now.`);
  });
});

// ─── P-4 scope drift ──────────────────────────────────────────────────────────

describe('renderScopeDriftMessage (P-4)', () => {
  const drift = (targets: readonly string[], conclusion: PolicyEvaluation['conclusion'] = 'block'): PolicyEvaluation =>
    makeEvaluation({ conclusion, reason: 'scope_drift', outOfScope: targets, missing: { acts: [], customChecks: [] } });
  const paths = (n: number): string[] => Array.from({ length: n }, (_, i) => `docs/file-${i}.md`);

  it('uses different first lines for the block and the reminder tier', () => {
    expect(renderScopeDriftMessage(args(ZH, { evaluation: drift(paths(1)) })).startsWith('[PD 规则] 这次修改超出了你登记的范围（第 2 版）：\n- docs/file-0.md\n')).toBe(true);
    expect(renderScopeDriftMessage(args(ZH, { evaluation: drift(paths(1), 'remind') })).startsWith('[PD 提醒] 这次修改超出了你登记的范围（第 2 版），已放行，但请先更新范围：\n')).toBe(true);
    expect(renderScopeDriftMessage(args(EN, { evaluation: drift(paths(1)) })).startsWith('[PD rule] This change goes outside the scope you declared (revision 2):\n')).toBe(true);
    expect(renderScopeDriftMessage(args(EN, { evaluation: drift(paths(1), 'remind') })).startsWith('[PD reminder] This change goes outside the scope you declared (revision 2). It was allowed, but update the scope first:\n')).toBe(true);
  });

  it('renders the full text in both languages (snapshots)', () => {
    expect(renderScopeDriftMessage(args(ZH, { evaluation: drift(paths(7)) }))).toMatchSnapshot();
    expect(renderScopeDriftMessage(args(EN, { evaluation: drift(paths(7), 'remind') }))).toMatchSnapshot();
  });

  it('lists at most 5 targets and says how many were left out', () => {
    const text = renderScopeDriftMessage(args(EN, { evaluation: drift(paths(12)) }));
    expect(linesOf(text).filter((line) => line.startsWith('- '))).toEqual(paths(5).map((p) => `- ${p}`));
    expect(text).toContain('\n...and 7 more\n');
    expect(renderScopeDriftMessage(args(ZH, { evaluation: drift(paths(6)) }))).toContain('\n……另有 1 个\n');
    expect(renderScopeDriftMessage(args(EN, { evaluation: drift(paths(5)) }))).not.toContain('more');
  });

  it('gives the widen-scope instruction with the suggested file and the declare command', () => {
    const text = renderScopeDriftMessage(args(EN, { evaluation: drift(paths(1)) }));
    expect(text).toContain(`add these paths to acts.scope.inScope in ${FILE}, explain why in situation.reason, then run: ${DECLARE}`);
    expect(text.endsWith('If not: continue within the declared scope.')).toBe(true);
  });

  it('drops the revision when it is unknown and uses the fixed sentence when there is no declare command', () => {
    const text = renderScopeDriftMessage(args(EN, { evaluation: drift(paths(1)), ctx: { scopeRevision: null, declareHint: null, suggestedFile: null } }));
    expect(text.startsWith('[PD rule] This change goes outside the scope you declared:\n')).toBe(true);
    expect(text).toContain('in a JSON file under .principles/modes/, explain why in situation.reason, PD cannot determine your session right now.');
  });
});

// ─── explainTrace (P-9) ───────────────────────────────────────────────────────

describe('explainTrace (P-9)', () => {
  const HISTORY_ROWS: readonly HistoryRow[] = [
    { kind: 'write', tool: 'edit', outcome: 'failure', commandClasses: [], targets: [] },
    { kind: 'write', tool: 'edit', outcome: 'failure', commandClasses: [], targets: [] },
    { kind: 'read', tool: 'read', outcome: 'success', commandClasses: [], targets: [] },
  ];
  const explain = (expr: Expr, facts: ExprFacts, locale: PdLocale = ZH): readonly string[] => explainTrace(evaluateExpression(expr, facts).trace, locale);

  it('renders a numeric comparison with the value and the constant', () => {
    const expr: Expr = { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } };
    expect(explain(expr, { 'session.writeTargets': 4 })).toEqual(['本会话已修改文件数的下限为 4（不少于 3）']);
    expect(explain(expr, { 'session.writeTargets': 4 }, EN)).toEqual(['the lower bound on files modified in this session is 4 (at least 3)']);
  });

  it('renders text comparisons with the enum label', () => {
    const eq: Expr = { cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } };
    const ne: Expr = { cmp: '!=', left: { fact: 'action.bashRisk' }, right: { const: 'safe' } };
    expect(explain(eq, { 'action.bashRisk': 'dangerous' })).toEqual(['命令的风险等级是「高破坏性」']);
    expect(explain(ne, { 'action.bashRisk': 'dangerous' })).toEqual(['命令的风险等级不是「安全（只读）」']);
    expect(explain(eq, { 'action.bashRisk': 'dangerous' }, EN)).toEqual(['risk level of the command is "dangerous"']);
  });

  it('renders a time comparison as later / earlier', () => {
    const later: Expr = { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    const facts: ExprFacts = { 'session.lastWriteAt': '2026-01-02T00:00:00.000Z', 'session.previousHighImpactAt': '2026-01-01T00:00:00.000Z' };
    expect(explain(later, facts)).toEqual(['最近一次修改文件的时间晚于上一次高影响操作的时间']);
    expect(explain({ ...later, cmp: '<' }, { ...facts, 'session.lastWriteAt': '2025-01-01T00:00:00.000Z' }, EN)).toEqual(['time of the latest file change is earlier than time of the previous high-impact action']);
  });

  it('renders in / anyIn with enum labels (commit, push or publish, rewrite history)', () => {
    const inExpr: Expr = { in: { fact: 'action.bashRisk' }, list: { const: ['dangerous', 'unknown'] } };
    expect(explain(inExpr, { 'action.bashRisk': 'dangerous' })).toEqual(['命令的风险等级是 高破坏性、无法判断']);
    const anyIn: Expr = { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_publish', 'vcs_rewrite'] } };
    expect(explain(anyIn, { 'action.commandClasses': ['vcs_commit', 'vcs_publish'] })).toEqual(['命令的版本控制类别包含 推送或发布']);
    expect(explain(anyIn, { 'action.commandClasses': ['vcs_commit', 'vcs_publish'] }, EN)).toEqual(['version-control class of the command includes push or publish']);
  });

  it('renders anyUnder with the matching prefix and the first 3 targets, and allUnder with the prefixes', () => {
    const any: Expr = { anyUnder: { fact: 'action.targets' }, prefixes: ['docs/', 'src/'] };
    const targets = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'docs/x.md'];
    expect(explain(any, { 'action.targets': targets })).toEqual(['修改的文件中有位于 src/ 下的：src/a.ts、src/b.ts、src/c.ts']);
    expect(explain(any, { 'action.targets': targets }, EN)).toEqual(['some changed files are under src/: src/a.ts, src/b.ts, src/c.ts']);
    const all: Expr = { allUnder: { fact: 'action.targets' }, prefixes: ['docs/', 'src/'] };
    expect(explain(all, { 'action.targets': ['src/a.ts', 'docs/x.md'] })).toEqual(['修改的文件全部位于 docs/、src/ 下']);
    expect(explain(all, { 'action.targets': ['src/a.ts'] }, EN)).toEqual(['all changed files are under docs/, src/']);
  });

  it('renders known / unknown and a boolean fact', () => {
    const known: Expr = { known: 'session.lastWriteAt' };
    expect(explain(known, { 'session.lastWriteAt': '2026-01-01T00:00:00.000Z' })).toEqual(['已知最近一次修改文件的时间']);
    expect(explain({ not: known }, {})).toEqual(['最近一次修改文件的时间未知']);
    expect(explain({ fact: 'session.hasWrites' }, { 'session.hasWrites': true }, EN)).toEqual(['files were modified in this session']);
  });

  it('prefixes a condition that holds under a not with "not:"', () => {
    const expr: Expr = { not: { fact: 'action.isSensitivePath' } };
    expect(explain(expr, { 'action.isSensitivePath': false })).toEqual(['并非：涉及敏感路径']);
    expect(explain(expr, { 'action.isSensitivePath': false }, EN)).toEqual(['not: touches a sensitive path']);
  });

  it('renders a history count with the window and the filter', () => {
    const expr: Expr = { cmp: '>=', left: { countHistory: { kind: ['write'], outcome: ['failure'] }, window: 5 }, right: { const: 2 } };
    expect(explain(expr, { history: HISTORY_ROWS })).toEqual(['最近 5 次操作中有 2 次修改文件类、失败（不少于 2）']);
    expect(explain(expr, { history: HISTORY_ROWS }, EN)).toEqual(['2 of the last 5 actions were of kind write, failed (at least 2)']);
  });

  it('returns one line per condition, and an empty list when there are none', () => {
    expect(explain(TRIGGER, TRIGGER_FACTS)).toHaveLength(2);
    expect(explain({ fact: 'session.hasWrites' }, { 'session.hasWrites': false })).toEqual([]);
  });

  it('does not throw on a malformed trace', () => {
    expect(explainTrace({ conditions: 'oops' } as never, EN)).toEqual([]);
    expect(explainTrace({ conditions: [{ leaf: 'cmp', facts: [], detail: { kind: 'cmp', op: '==', left: null, right: null } }], unknownFacts: [], notes: [] } as never, EN)).toEqual(['(no trigger explanation available)']);
  });
});

// ─── explainExpression (P-9, card) ────────────────────────────────────────────

describe('explainExpression (P-9)', () => {
  it('explains and / or / not for the card', () => {
    const expr: Expr = {
      and: [
        { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
        { or: [{ cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } }, { not: { fact: 'session.hasWrites' } }] },
      ],
    };
    const zh = explainExpression(expr, ZH);
    expect(zh.oneLine).toBe('同时满足：本会话已修改文件数的下限不少于 3；（以下任一：命令的风险等级是「高破坏性」；并非：本会话已修改过文件）');
    expect(zh.lines).toEqual(['本会话已修改文件数的下限不少于 3', '以下任一：命令的风险等级是「高破坏性」；并非：本会话已修改过文件']);
    const en = explainExpression(expr, EN);
    expect(en.oneLine).toBe('all of: the lower bound on files modified in this session is at least 3; (any of: risk level of the command is "dangerous"; not: files were modified in this session)');
  });

  it('gives an or a heading line and one bullet per branch', () => {
    const expr: Expr = { or: [{ fact: 'session.hasWrites' }, { known: 'session.lastWriteAt' }] };
    expect(explainExpression(expr, ZH).lines).toEqual(['以下任一：', '- 本会话已修改过文件', '- 已知最近一次修改文件的时间']);
    expect(explainExpression(expr, EN).lines).toEqual(['any of:', '- files were modified in this session', '- time of the latest file change is known']);
  });

  it('explains leaves without values: history counts, anyUnder, text, time and lists', () => {
    expect(explainExpression({ cmp: '>=', left: { countHistory: { outcome: ['failure'] }, window: 3 }, right: { const: 2 } }, ZH).oneLine).toBe('最近 3 次操作中失败的次数不少于 2');
    expect(explainExpression({ anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] }, EN).oneLine).toBe('some changed files are under src/');
    expect(explainExpression({ cmp: '!=', left: { fact: 'action.bashRisk' }, right: { const: 'safe' } }, ZH).oneLine).toBe('命令的风险等级不是「安全（只读）」');
    expect(explainExpression({ cmp: '<', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } }, ZH).oneLine).toBe('最近一次修改文件的时间早于上一次高影响操作的时间');
    expect(explainExpression({ in: { fact: 'action.bashRisk' }, list: { const: ['dangerous'] } }, ZH).oneLine).toBe('命令的风险等级是 高破坏性');
    expect(explainExpression({ anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit'] } }, EN).oneLine).toBe('version-control class of the command includes commit');
  });

  it('does not throw on a deeply nested or malformed expression', () => {
    let deep: Expr = { fact: 'session.hasWrites' };
    for (let i = 0; i < 200; i += 1) deep = { not: deep };
    expect(explainExpression(deep, EN).oneLine.length).toBeGreaterThan(0);
    expect(explainExpression({ cmp: '==', left: null, right: null } as never, EN).oneLine.length).toBeGreaterThan(0);
  });
});

// ─── P-1 situation guidance ───────────────────────────────────────────────────

describe('renderSituationGuidance (P-1)', () => {
  it('renders the guidance with live rule lines (snapshots)', () => {
    const livePromptLines = ['Large change: when the lower bound on files modified in this session is at least 3, first complete Investigate.', 'Dangerous commands: when the risk level is dangerous, first complete Verify.'];
    expect(renderSituationGuidance({ declareHint: DECLARE, livePromptLines, locale: ZH })).toMatchSnapshot();
    expect(renderSituationGuidance({ declareHint: DECLARE, livePromptLines, locale: EN })).toMatchSnapshot();
  });

  it('starts and ends with the template wording', () => {
    const zh = renderSituationGuidance({ declareHint: DECLARE, livePromptLines: ['规则甲：…'], locale: ZH });
    expect(zh.startsWith('[PD 工作状态]\n动手之前，先判断当前情况属于哪一类，再决定投入多少思考：\n- 例行：')).toBe(true);
    expect(zh).toContain(`然后运行：\n${DECLARE}\n文件格式：{"version":2,`);
    expect(zh).toContain('"decisionBasis":{"principles":[{"principleId":"<id>"}],"rationale":"<10-500 chars>"}');
    expect(zh.endsWith('本工作区当前生效的规则：\n- 规则甲：…')).toBe(true);
    const en = renderSituationGuidance({ declareHint: DECLARE, livePromptLines: ['Rule A: ...'], locale: EN });
    expect(en.startsWith('[PD working state]\nBefore you act, decide which kind of situation this is, then spend thinking accordingly:\n- Routine:')).toBe(true);
    expect(en).toContain('File format: {"version":2,');
    expect(en).toContain('"decisionBasis":{"principles":[{"principleId":"<id>"}],"rationale":"<10-500 chars>"}');
    expect(en.endsWith('Rules active in this workspace:\n- Rule A: ...')).toBe(true);
  });

  it('leaves out the rule section when no rule is live, and uses the fallback line without a declare command', () => {
    const text = renderSituationGuidance({ declareHint: null, livePromptLines: [], locale: ZH });
    expect(text).not.toContain('本工作区当前生效的规则');
    expect(text).toContain('登记不授予权限');
    const english = renderSituationGuidance({ declareHint: null, livePromptLines: [], locale: EN });
    expect(english).toContain('Registration grants no permission');
    for (const message of [text, english]) {
      expect(message).not.toMatch(/\.principles\/modes|mode declare|JSON|pd_register_decision/);
    }
  });

  it('adapts situation guidance to decisionToolState in both locales', () => {
    const listedZh = renderSituationGuidance({
      declareHint: null, livePromptLines: [], locale: ZH,
      decisionToolState: { capabilityStage: 'listed', enabled: true },
    });
    expect(listedZh).toContain('pd_register_decision');
    expect(listedZh).toContain('例行任务无需登记');
    expect(listedZh).toContain('登记不授予权限');

    const listedEn = renderSituationGuidance({
      declareHint: null, livePromptLines: [], locale: EN,
      decisionToolState: { capabilityStage: 'listed', enabled: true },
    });
    expect(listedEn).toContain('pd_register_decision');
    expect(listedEn).toContain('Routine tasks need no registration');
    expect(listedEn).toContain('Registration grants no permission');

    const discZh = renderSituationGuidance({
      declareHint: null, livePromptLines: [], locale: ZH,
      decisionToolState: { capabilityStage: 'discoverable', enabled: true },
    });
    expect(discZh).toContain('若当前工具列表有决策登记工具');
    expect(discZh).not.toContain('pd_register_decision');

    const discEn = renderSituationGuidance({
      declareHint: null, livePromptLines: [], locale: EN,
      decisionToolState: { capabilityStage: 'discoverable', enabled: true },
    });
    expect(discEn).toContain('if the PD decision registration tool is available');
    expect(discEn).not.toContain('pd_register_decision');

    for (const state of [
      { capabilityStage: 'listed' as const, enabled: false },
      { capabilityStage: 'unavailable' as const, enabled: true },
      { capabilityStage: 'unknown' as const, enabled: true },
    ]) {
      for (const locale of [ZH, EN] as const) {
        const msg = renderSituationGuidance({ declareHint: null, livePromptLines: [], locale, decisionToolState: state });
        expect(msg).not.toContain('pd_register_decision');
        expect(msg).not.toMatch(/\.principles\/modes|mode declare|JSON/);
      }
    }
  });

  it('uses conditional OpenClaw guidance without claiming the unknown tool is listed', () => {
    for (const locale of [ZH, EN] as const) {
      const livePromptLines = ['Verify the deliverable before acting'];
      const unknownOpenClaw = { capabilityStage: 'unknown' as const, enabled: true, hostKind: 'openclaw' as const };
      const render = (decisionToolState: Parameters<typeof renderSituationGuidance>[0]['decisionToolState'], rules = livePromptLines) =>
        renderSituationGuidance({ declareHint: null, livePromptLines: rules, locale, decisionToolState });
      const text = render(unknownOpenClaw);
      expect(text).toContain(locale === EN ? 'if the PD decision registration tool is available in your current tool list' : '若当前工具列表有决策登记工具');
      expect(text).toContain(locale === EN ? 'For a consequential choice or required evidence' : '遇到影响下一步的取舍或确有登记要求时');
      expect(text).toContain(locale === EN ? 'Routine tasks need no registration' : '例行任务无需登记');
      expect(text).toContain(locale === EN ? 'If the tool is not listed, continue permitted work' : '若当前工具未列出，继续已获准的工作');
      expect(text).toContain(locale === EN ? 'Registration grants no permission' : '登记不授予权限');
      expect(text).not.toMatch(/pd_register_decision|mode declare|\.principles\/modes/);

      const generic = render({ capabilityStage: 'unknown', enabled: true });
      for (const state of [
        { ...unknownOpenClaw, enabled: false },
        { ...unknownOpenClaw, capabilityStage: 'unavailable' as const },
        { ...unknownOpenClaw, hostKind: 'codex' as const },
        { ...unknownOpenClaw, hostKind: 'workbuddy' as const },
      ]) expect(render(state)).toBe(generic);
      expect(render(unknownOpenClaw, [])).toBe(render({ capabilityStage: 'unknown', enabled: true }, []));
    }
  });

  it('uses pd_register_decision recovery for block and scope drift across full/fields/keys when tool is available and declareHint is null', () => {
    const five: readonly CognitiveActId[] = ['clarify', 'investigate', 'weigh', 'anticipate', 'scope'];
    for (const locale of [ZH, EN] as const) {
      const normal = renderBlockMessage(args(locale, {
        policy: makePolicy({ acts: ['investigate', 'scope'], checks: CHECKS }),
        evaluation: makeEvaluation({ missing: { acts: ['investigate', 'scope'], customChecks: ['c0', 'c1'] } }),
        ctx: { declareHint: null, waiveHint: null, decisionToolAvailable: true },
      }));
      expect(normal).toContain('pd_register_decision');
      expect(normal).toContain('c0');
      expect(normal).toContain('c1');
      expect(normal).not.toContain('"customAnswers"');
      expect(normal).not.toContain('.principles/modes/');

      const compact = renderBlockMessage(args(locale, {
        policy: makePolicy({
          acts: five,
          checks: [0, 1, 2].map((i) => ({ id: `k${i}`, act: five[i] ?? 'clarify', question: `q${i} ${'x'.repeat(180)}` })),
          why: 'w'.repeat(400),
        }),
        evaluation: makeEvaluation({ missing: { acts: five, customChecks: ['k0', 'k1', 'k2'] } }),
        ctx: { declareHint: null, waiveHint: null, decisionToolAvailable: true },
      }));
      expect(compact.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
      expect(compact).toContain('pd_register_decision');
      expect(compact).toContain('k0');
      expect(compact).toContain('k1');
      expect(compact).toContain('k2');
      expect(compact).not.toContain('.principles/modes/');

      const keysOnly = renderBlockMessage(args(locale, {
        policy: makePolicy({
          acts: five,
          checks: [0, 1, 2].map((i) => ({ id: `z${i}`, act: five[i] ?? 'clarify', question: `q${i} ${'y'.repeat(350)}` })),
          why: 'w'.repeat(400),
        }),
        evaluation: makeEvaluation({ missing: { acts: five, customChecks: ['z0', 'z1', 'z2'] } }),
        ctx: { declareHint: null, waiveHint: null, decisionToolAvailable: true },
      }));
      expect(keysOnly.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
      expect(keysOnly).toContain('pd_register_decision');
      expect(keysOnly).not.toContain('.principles/modes/');

      const scope = renderScopeDriftMessage(args(locale, {
        evaluation: makeEvaluation({ conclusion: 'block', reason: 'scope_drift', outOfScope: ['src/other.ts'], missing: { acts: [], customChecks: [] } }),
        ctx: { declareHint: null, suggestedFile: null, decisionToolAvailable: true },
      }));
      expect(scope).toContain('pd_register_decision');
      expect(scope).toContain('scope.inScope');
      expect(scope).not.toContain('.principles/modes/');
    }
  });
});

// ─── Robustness and integration ───────────────────────────────────────────────

describe('robustness', () => {
  it('returns a short fallback with the state name and the reason for malformed input, never throwing', () => {
    const broken = { evaluation: makeEvaluation({ reason: 'obligation_unmet' }), policy: undefined, ctx: makeCtx(), locale: EN } as never;
    expect(renderBlockMessage(broken)).toBe('[PD rule] The "" state is not complete (reason: obligation_unmet). See the PD Console for details.');
    const noMissing = { ...args(ZH), evaluation: { ...makeEvaluation(), missing: undefined } } as never;
    expect(renderReminderMessage(noMissing)).toContain('「大改动前先摸清现状」状态未完成（原因：obligation_unmet）');
    expect(renderScopeDriftMessage({ ...args(EN), ctx: undefined } as never)).toContain('state is not complete');
  });

  it('removes control characters from inserted text but keeps the text on one line', () => {
    const policy = makePolicy({ why: 'line one\nline two\u0007\u001b[31m', label: 'La\u0000bel' });
    const text = renderBlockMessage(args(EN, { policy }));
    expect(text).toContain('Why: line one line two[31m');
    expect(text).toContain('"Label" state');
    const codes = [...text].map((ch) => ch.codePointAt(0) ?? 0);
    expect(codes.filter((code) => (code < 0x20 && code !== 0x0a) || code === 0x7f)).toEqual([]);
  });

  it('is a pure function: equal input gives equal output', () => {
    const input = args(EN);
    expect(renderBlockMessage(input)).toBe(renderBlockMessage(input));
    expect(renderReminderMessage(input)).toBe(renderReminderMessage(input));
  });
});

describe('createPolicyMessageRenderer through toRuleHostResult', () => {
  function request(over: { start?: 'block' | 'remind'; scope?: boolean } = {}): PolicyEvaluationRequest {
    const policy = makePolicy({ acts: ['investigate'], checks: [] });
    return {
      policy: { ...policy, trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: over.scope === true ? 99 : 3 } } },
      enforcement: { start: over.start ?? 'block', escalateAfterReminders: null, waiverQuota: 1 },
      input: {
        action: { toolName: 'edit', normalizedPath: 'src/a.ts', paramsSummary: {}, canonicalKind: 'write', targetPaths: ['src/a.ts'] },
        workspace: { isRiskPath: false },
        session: { sessionId: 's1' },
        evolution: { epTier: 0 },
        derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
      },
      facts: { 'session.writeTargets': 4 },
      modeState: {
        version: 1,
        status: over.scope === true ? 'declared' : 'absent',
        acts: over.scope === true ? { investigate: { recordedAt: '2026-01-01T10:00:00.000Z', revision: 1, customAnswerIds: [] } } : {},
        scopePaths: over.scope === true ? ['docs/'] : null,
        scopeRevision: over.scope === true ? 3 : null,
        latestSituationClass: null,
        waiversByRule: {},
        remindersByRule: {},
        declareHint: DECLARE,
        waiveHint: WAIVE,
        suggestedFile: FILE,
      },
      env: { locale: EN, platform: 'linux', ruleId: 'rule-1', effectiveExemptPrefixes: [] },
    };
  }

  it('block text reaches RuleHostResult.reason', () => {
    const req = request();
    const result = toRuleHostResult(evaluatePolicy(req), req, createPolicyMessageRenderer());
    expect(result.decision).toBe('block');
    expect(result.reason.startsWith('[PD rule] Before you continue with this action, enter the "Large change" state.')).toBe(true);
    expect(result.reason).toContain('pd mode waive --rule rule-1 --reason');
  });

  it('reminder text reaches RuleHostResult.advisory', () => {
    const req = request({ start: 'remind' });
    const result = toRuleHostResult(evaluatePolicy(req), req, createPolicyMessageRenderer());
    expect(result.decision).toBe('allow');
    expect(result.advisory?.startsWith('[PD reminder] This action was allowed')).toBe(true);
  });

  it('scope drift, at either tier, uses the scope-drift text and not the block or reminder text', () => {
    for (const start of ['block', 'remind'] as const) {
      const req = request({ start, scope: true });
      const evaluation = evaluatePolicy(req);
      expect(evaluation.reason).toBe('scope_drift');
      const result = toRuleHostResult(evaluation, req, createPolicyMessageRenderer());
      const text = start === 'block' ? result.reason : (result.advisory ?? '');
      expect(text).toContain('This change goes outside the scope you declared (revision 3)');
      expect(text).toContain('- src/a.ts');
    }
  });
});
