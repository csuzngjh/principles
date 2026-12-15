/**
 * SPEC-PD-FORMAL-VERIFICATION-001 T8: runtime purity and non-interference.
 *
 * These tests check the actual V8 semantics the kernel relies on: frozen inputs
 * stay usable, evaluation is identical under UTC and UTC+8, timezone-less
 * datetimes never become host-local time, and irrelevant knobs do not leak into
 * the judgement. A small TypeScript-AST lint guards the kernel against ambient
 * clock, randomness, process and filesystem dependencies.
 */
import { describe, expect, it, vi } from 'vitest';
import { parse as parseTypeScript } from '@typescript-eslint/parser';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModeStateFact, RuleContextV2 } from '../rule-context-v2.js';
import { evaluatePolicy, type PolicyEvaluationRequest } from '../rule-policy/policy-evaluator.js';
import type { ExprFacts } from '../rule-policy/rule-expression.js';
import type { RulePolicyV2 } from '../rule-policy/rule-policy.js';
import { RULE_ID, inputOf } from './helpers/policy-evaluator-generators.js';

const T0 = '2026-01-01T10:00:00.000Z';
const ACT_AFTER_BASE_PLUS8 = '2026-01-01T20:00:00+08:00';
const BASE_FACT = 'session.previousHighImpactAt';

function policy(): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-purity',
    appliesTo: ['write'],
    trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 1 } },
    obligation: {
      label: 'Purity obligation',
      acts: ['investigate'],
      customChecks: [],
      freshAfter: BASE_FACT,
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Purity tests need evidence.' },
    tests: [],
  };
}

function modeState(over: Partial<ModeStateFact> = {}): ModeStateFact {
  return {
    version: 1,
    status: 'declared',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: 'pd mode declare --file plan.json',
    waiveHint: 'pd mode waive --reason "..."',
    suggestedFile: '.principles/modes/s1.json',
    ...over,
  };
}

function request(over: { facts?: ExprFacts; modeState?: ModeStateFact; reminder?: boolean } = {}): PolicyEvaluationRequest {
  return {
    policy: policy(),
    enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    input: inputOf({ kind: 'write', targets: ['src/a.ts'], recovery: undefined }),
    facts: over.facts ?? { 'session.writeTargets': 1, [BASE_FACT]: T0 },
    modeState: over.modeState ?? modeState(),
    env: { locale: 'en', platform: 'linux', ruleId: RULE_ID, effectiveExemptPrefixes: [], designGateResolution: 'approved' },
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function withTimezone<T>(timezone: string, run: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = timezone;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

describe('Policy_Evaluator T8 runtime purity', () => {
  it('evaluates a deep-frozen request and does not mutate it', () => {
    const req = request({ modeState: modeState({ acts: { investigate: { recordedAt: ACT_AFTER_BASE_PLUS8, revision: 1, customAnswerIds: [] } } }) });
    const frozen = deepFreeze(structuredClone(req));
    const before = JSON.stringify(frozen);
    const expected = evaluatePolicy(req);
    expect(evaluatePolicy(frozen)).toEqual(expected);
    expect(evaluatePolicy(frozen)).toEqual(expected);
    expect(JSON.stringify(frozen)).toBe(before);
  });

  it('is identical under UTC and UTC+8, including timezone-less input degradation', () => {
    const control = (timezone: string): number => withTimezone(timezone, () => Date.parse('2026-01-01T10:00:00'));
    expect(control('UTC')).not.toBe(control('Asia/Shanghai'));

    const satisfied = request({ modeState: modeState({ acts: { investigate: { recordedAt: ACT_AFTER_BASE_PLUS8, revision: 1, customAnswerIds: [] } } }) });
    const timezoneLessBase = request({ facts: { 'session.writeTargets': 1, [BASE_FACT]: '2026-01-01T10:00:00' } });
    for (const req of [satisfied, timezoneLessBase]) {
      const utc = withTimezone('UTC', () => evaluatePolicy(req));
      const plus8 = withTimezone('Asia/Shanghai', () => evaluatePolicy(req));
      expect(plus8).toEqual(utc);
    }
    expect(withTimezone('UTC', () => evaluatePolicy(timezoneLessBase))).toMatchObject({ conclusion: 'unknown', reason: 'freshness_unknown' });
  });

  it('does not consult Date.now while judging', () => {
    const req = request();
    const expected = evaluatePolicy(req);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('ambient clock read');
    });
    try {
      expect(evaluatePolicy(req)).toEqual(expected);
    } finally {
      spy.mockRestore();
    }
  });

  it('is independent of waiverQuota, locale, rendering hints and input.context.history', () => {
    const baseMode = modeState();
    const req = request({ modeState: baseMode });
    const expected = evaluatePolicy(req);
    expect(expected.conclusion).toBe('remind');

    const context: RuleContextV2 = {
      version: 2,
      get history(): never {
        throw new Error('context.history was read');
      },
      facts: { priorReadOfTarget: 'unknown', readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null },
    };
    const variants: PolicyEvaluationRequest[] = [
      { ...req, enforcement: { ...req.enforcement, waiverQuota: 0 } },
      { ...req, enforcement: { ...req.enforcement, waiverQuota: 3 } },
      { ...req, env: { ...req.env, locale: 'zh-CN' } },
      {
        ...req,
        modeState: modeState({ declareHint: 'different declare', waiveHint: 'different waive', suggestedFile: 'different.md' }),
      },
      { ...req, input: { ...req.input, context } },
    ];
    for (const variant of variants) expect(evaluatePolicy(variant)).toEqual(expected);
  });

  it('AST purity lint: the kernel has no ambient clock, randomness, process or filesystem dependency', () => {
    interface AstNode {
      readonly type: string;
      readonly range?: readonly [number, number];
      readonly name?: unknown;
      readonly expression?: unknown;
      readonly arguments?: unknown;
      readonly source?: unknown;
      readonly [key: string]: unknown;
    }

    const asNode = (value: unknown): AstNode | undefined => {
      if (typeof value !== 'object' || value === null) return undefined;
      const candidate = value as { type?: unknown };
      return typeof candidate.type === 'string' ? (value as AstNode) : undefined;
    };
    const expressionText = (value: unknown, code: string): string => {
      const node = asNode(value);
      return node?.range === undefined ? '' : code.slice(node.range[0], node.range[1]);
    };

    const here = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../rule-policy/policy-evaluator.ts',
      '../rule-policy/rule-expression.ts',
      '../rule-policy/rule-policy.ts',
      '../rule-policy/rule-policy-paths.ts',
      '../rule-policy/fact-catalog.ts',
      '../rule-policy/cognitive-acts.ts',
      '../rule-policy/mode-declaration.ts',
      '../rule-host-contracts.ts',
      '../rule-context-v2.ts',
      '../command-class.ts',
      '../bash-shell-structure.ts',
      '../tool-semantic-baseline.ts',
      '../design-gate-facts.ts',
    ];
    const violations: string[] = [];
    for (const file of files) {
      const filename = path.resolve(here, file);
      const code = readFileSync(filename, 'utf8');
      const ast = parseTypeScript(code, { sourceType: 'module', ecmaVersion: 2024, range: true }) as unknown;
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const child of value) visit(child);
          return;
        }
        const node = asNode(value);
        if (node === undefined) return;
        if (node.type === 'MemberExpression') {
          const text = expressionText(node, code);
          if (['Date.now', 'Math.random', 'performance.now'].includes(text)) violations.push(`${file}:${text}`);
        }
        if (node.type === 'CallExpression' && expressionText(node.expression, code) === 'Date' && Array.isArray(node.arguments) && node.arguments.length === 0) {
          violations.push(`${file}:Date()`);
        }
        if (node.type === 'NewExpression' && expressionText(node.expression, code) === 'Date' && Array.isArray(node.arguments) && node.arguments.length === 0) {
          violations.push(`${file}:new Date()`);
        }
        if (node.type === 'Identifier' && node.name === 'process') violations.push(`${file}:process`);
        if (node.type === 'ImportDeclaration') {
          const source = asNode(node.source);
          const specifier = typeof source?.value === 'string' ? source.value : '';
          if (['fs', 'node:fs', 'path', 'node:path', 'child_process', 'node:child_process'].includes(specifier)) violations.push(`${file}:import ${specifier}`);
        }
        for (const child of Object.values(node)) {
          if (typeof child === 'object' && child !== null) visit(child);
        }
      };
      visit(ast);
    }
    expect(violations).toEqual([]);
  });
});
