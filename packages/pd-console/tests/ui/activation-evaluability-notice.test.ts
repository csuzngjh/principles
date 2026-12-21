// @vitest-environment jsdom
/**
 * Continue-observing enforcement, task 5.2 (Requirements 3.2, 3.3, 3.4).
 *
 * An ACTIVE rule that the gate will not evaluate must say so on its card; a
 * state we cannot read must say "unknown" and never look like "running".
 * The projection is unit-tested; the card is mounted for real with the REAL
 * locale files so the Owner-facing copy is what is asserted.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ActivationFactCard } from '../../src/ui/pages/activation/ActivationPage.js';
import {
  EVALUABILITY_REASON_CODES,
  projectEvaluabilityNotice,
} from '../../src/ui/pages/activation/activation-evaluability-notice.js';
import { validateActivations } from '../../src/ui/utils/validators.js';

type Locale = Record<string, unknown>;
const load = (name: string): Locale => JSON.parse(readFileSync(join(__dirname, '../../src/ui/i18n', name + '.json'), 'utf8')) as Locale;
const zh = load('zh-CN');
const en = load('en');
function lookup(locale: Locale, key: string): string | undefined {
  let node: unknown = locale;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, part)) return undefined;
    node = (node as Locale)[part];
  }
  return typeof node === 'string' ? node : undefined;
}
function flatten(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => flatten(v, prefix === '' ? k : `${prefix}.${k}`));
}

const lang = vi.hoisted(() => ({ current: 'en' }));
vi.mock('../../src/ui/api.js', () => ({
  fetchAllActivations: vi.fn(),
  disableActivation: vi.fn(),
  fetchLifecycleMetrics: vi.fn(),
  fetchReceiptCounts: vi.fn(),
  fetchRuleCodeOwnerReview: vi.fn(async () => ({ success: true, data: null })),
  fetchApprovedRuleRevisionPreview: vi.fn(),
  reviseApprovedRuleOnce: vi.fn(),
  proposePromptRevision: vi.fn(),
  ruleCodeDecision: vi.fn(),
  pauseAllRuleCode: vi.fn(),
  releaseRuleCodePause: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const locale = lang.current === 'zh-CN' ? zh : en;
      const template = lookup(locale, key) ?? `MISSING:${key}`;
      return Object.entries(options ?? {}).reduce((acc, [n, v]) => acc.replaceAll(`{{${n}}}`, String(v)), template);
    },
    i18n: { language: lang.current },
  }),
}));
afterEach(() => { cleanup(); lang.current = 'en'; });

function makeRecord(overrides?: Record<string, unknown>) {
  return {
    activationId: 'act-1',
    artifactId: 'artifact-1',
    principleId: 'principle-1',
    channel: 'code_tool_hook',
    action: 'code_tool_hook_shadow_activate',
    targetRef: 'impl://rule-1',
    activatedAt: '2026-06-01T10:00:00.000Z',
    status: 'active',
    ...overrides,
  };
}
function renderCard(record: Record<string, unknown>) {
  return render(createElement(MemoryRouter, null, createElement(ActivationFactCard, {
    record, lifecycleData: null, onDisable: () => undefined, disabling: false, onChanged: () => undefined,
  } as never)));
}
const NOTICE = 'activation-evaluability-act-1';

describe('projectEvaluabilityNotice', () => {
  it('is none when the field is absent or the rule is evaluable', () => {
    expect(projectEvaluabilityNotice(undefined)).toEqual({ kind: 'none' });
    expect(projectEvaluabilityNotice({ evaluable: true })).toEqual({ kind: 'none' });
  });
  it('is unknown for evaluable "unknown"', () => {
    expect(projectEvaluabilityNotice({ evaluable: 'unknown' })).toEqual({ kind: 'unknown' });
  });
  it.each(EVALUABILITY_REASON_CODES)('maps %s to its own reason and next-action keys with no raw code', (code) => {
    const notice = projectEvaluabilityNotice({ evaluable: false, reasonCode: code });
    expect(notice.kind).toBe('not_running');
    if (notice.kind !== 'not_running') return;
    expect(notice.rawCode).toBeUndefined();
    for (const key of [notice.reasonKey, notice.nextActionKey]) {
      expect(lookup(zh, key), key).toBeTruthy();
      expect(lookup(en, key), key).toBeTruthy();
    }
  });
  it('sends an unmapped code to the generic branch and keeps the raw code', () => {
    const notice = projectEvaluabilityNotice({ evaluable: false, reasonCode: 'brand_new_code' });
    expect(notice).toMatchObject({ kind: 'not_running', rawCode: 'brand_new_code' });
    if (notice.kind === 'not_running') {
      expect(lookup(zh, notice.nextActionKey)).toContain('请查看运行诊断');
    }
  });
  it('does not treat inherited object keys as mapped codes', () => {
    const notice = projectEvaluabilityNotice({ evaluable: false, reasonCode: 'constructor' });
    expect(notice).toMatchObject({ kind: 'not_running', rawCode: 'constructor' });
  });
  it('a malformed wire value is normalized to unknown by the validator and never reads as running', () => {
    for (const bad of [{ evaluable: false }, { evaluable: false, reasonCode: '' }, { evaluable: 'yes' }, 'x', null, 7]) {
      const parsed = validateActivations({ activations: [makeRecord({ evaluability: bad })], status: 'ok' });
      expect(projectEvaluabilityNotice(parsed?.activations[0]?.evaluability)).toEqual({ kind: 'unknown' });
    }
  });
});

describe('locale files', () => {
  it('have identical pages.activation.evaluability key sets in zh-CN and en', () => {
    const keys = (l: Locale) => flatten(lookup(l, 'pages.activation.evaluability') === undefined
      ? ((l['pages'] as Locale)['activation'] as Locale)['evaluability'] : undefined).sort();
    const zhKeys = keys(zh);
    expect(zhKeys.length).toBeGreaterThan(5);
    expect(keys(en)).toEqual(zhKeys);
  });
  it('carries the Owner-facing headlines', () => {
    expect(lookup(zh, 'pages.activation.evaluability.notRunningTitle')).toBe('这条规则目前没有在运行');
    expect(lookup(zh, 'pages.activation.evaluability.unknownTitle')).toBe('无法确认这条规则是否在运行');
    expect(lookup(en, 'pages.activation.evaluability.notRunningTitle')).toBe('This rule is not running right now');
    expect(lookup(en, 'pages.activation.evaluability.unknownTitle')).toBe("We can't confirm whether this rule is running");
  });
});

describe('ActivationFactCard — evaluability notice', () => {
  it.each([
    ['absent', undefined],
    ['evaluable true', { evaluable: true }],
  ])('renders no notice when evaluability is %s', (_n, evaluability) => {
    renderCard(makeRecord(evaluability === undefined ? {} : { evaluability }));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });
  it('renders the not-running notice with reason and the restoring next action (zh-CN)', () => {
    lang.current = 'zh-CN';
    renderCard(makeRecord({ evaluability: { evaluable: false, reasonCode: 'enforcement_missing' } }));
    const block = screen.getByTestId(NOTICE);
    expect(block.textContent).toContain('这条规则目前没有在运行');
    expect(block.textContent).toContain('缺少执行方式的记录，系统已跳过它');
    expect(block.textContent).toContain('在这条规则上点一次“继续观察”即可恢复');
    expect(block.getAttribute('data-kind')).toBe('not_running');
    expect(block.textContent).not.toContain('enforcement_missing');
  });
  it('renders the not-running notice in English', () => {
    renderCard(makeRecord({ evaluability: { evaluable: false, reasonCode: 'enforcement_missing' } }));
    const block = screen.getByTestId(NOTICE);
    expect(block.textContent).toContain('This rule is not running right now');
    expect(block.textContent).toContain('Press “Continue observing” once on this rule to bring it back');
  });
  it('shows the raw code only for an unmapped code', () => {
    renderCard(makeRecord({ evaluability: { evaluable: false, reasonCode: 'brand_new_code' } }));
    expect(screen.getByTestId(NOTICE).textContent).toContain('brand_new_code');
  });
  it('renders unknown as "cannot confirm", never as not-running or running', () => {
    renderCard(makeRecord({ evaluability: { evaluable: 'unknown' } }));
    const block = screen.getByTestId(NOTICE);
    expect(block.getAttribute('data-kind')).toBe('unknown');
    expect(block.textContent).toContain("We can't confirm whether this rule is running");
    expect(block.textContent).not.toContain('MISSING:');
    expect(block.textContent).not.toContain('is not running right now');
  });
  it('renders nothing for a deactivated activation even when it is not evaluable', () => {
    renderCard(makeRecord({ status: 'deactivated', evaluability: { evaluable: false, reasonCode: 'enforcement_missing' } }));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });
});

describe('ActivationPage source wiring', () => {
  const src = readFileSync(join(__dirname, '../../src/ui/pages/activation/ActivationPage.tsx'), 'utf8');
  it('renders the notice from the projection result, not from raw fields', () => {
    expect(src).toContain('projectEvaluabilityNotice(record.evaluability, record.action)');
    expect(src).toContain("record.status === 'active'");
    expect(src).toContain('activation-evaluability-');
  });
});
