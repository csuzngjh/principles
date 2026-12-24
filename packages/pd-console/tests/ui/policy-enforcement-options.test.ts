// @vitest-environment jsdom
/**
 * The level picker and its parser (SPEC-PD-RULE-POLICY-IMPACT-001 R1, D02).
 *
 * The server judges which levels a rule can act with; the page only renders that
 * judgement. These tests pin the three things the Owner relies on: a refused level
 * is visible with its reason and cannot be picked; a judgement that cannot be read
 * is never turned into a restriction; and nothing is refused without the server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  EVERY_LEVEL_OFFERED,
  parsePolicyEnforcementOptions,
  reasonKeyOf,
} from '../../src/ui/pages/activation/policy-enforcement-options.js';
import { EnforcementStartSelect, isLevelOffered } from '../../src/ui/pages/activation/EnforcementStartSelect.js';

vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const zh = (await import('../../src/ui/i18n/zh-CN.json')).default;
  const en = (await import('../../src/ui/i18n/en.json')).default;
  const instance = createInstance();
  await instance.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh }, en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const t = instance.t.bind(instance);
  return { useTranslation: () => ({ t, i18n: instance }) };
});

const TURN_END_WITH_PUSHBACK = {
  evaluationPoint: 'turn_end', allowedStarts: ['observe', 'pushback'],
  unavailable: [{ start: 'remind', reason: 'incompatible_enforcement' }, { start: 'block', reason: 'incompatible_enforcement' }],
};

function optionStates(select: HTMLElement): Array<[string, boolean, string]> {
  return Array.from(select.querySelectorAll('option')).map((option) => {
    const element = option as HTMLOptionElement;
    return [element.value, element.disabled, element.textContent ?? ''];
  });
}

afterEach(cleanup);

describe('parsePolicyEnforcementOptions', () => {
  it('reads the server\'s judgement: every level in a fixed order, each offered or refused with its reason', () => {
    expect(parsePolicyEnforcementOptions(TURN_END_WITH_PUSHBACK)).toEqual({
      evaluationPoint: 'turn_end',
      options: [
        { start: 'observe', offered: true, reason: null },
        { start: 'remind', offered: false, reason: 'incompatible_enforcement' },
        { start: 'block', offered: false, reason: 'incompatible_enforcement' },
        { start: 'pushback', offered: true, reason: null },
      ],
    });
  });

  it('the order the server lists levels in does not change the order the page shows', () => {
    const parsed = parsePolicyEnforcementOptions({ evaluationPoint: 'tool_call', allowedStarts: ['block', 'observe'], unavailable: [{ start: 'pushback', reason: 'incompatible_enforcement' }, { start: 'remind', reason: 'host_capability_unavailable' }] });
    expect(parsed?.options.map((option) => option.start)).toEqual(['observe', 'remind', 'block', 'pushback']);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['a string', 'observe'],
    ['an empty object', {}],
    ['an unknown evaluation point', { evaluationPoint: 'sometimes', allowedStarts: ['observe'], unavailable: [] }],
    ['allowedStarts not a list', { evaluationPoint: 'tool_call', allowedStarts: 'observe', unavailable: [] }],
    ['an unknown level offered', { evaluationPoint: 'tool_call', allowedStarts: ['observe', 'block_hard'], unavailable: [] }],
    ['a level offered twice', { evaluationPoint: 'tool_call', allowedStarts: ['observe', 'observe', 'block', 'pushback'], unavailable: [] }],
    ['unavailable missing', { evaluationPoint: 'tool_call', allowedStarts: ['observe'] }],
    ['a level neither offered nor refused (half a list)', { evaluationPoint: 'tool_call', allowedStarts: ['observe'], unavailable: [] }],
    ['a level both offered and refused', { evaluationPoint: 'tool_call', allowedStarts: ['observe', 'block'], unavailable: [{ start: 'block', reason: 'incompatible_enforcement' }] }],
    ['a refusal without a reason', { evaluationPoint: 'tool_call', allowedStarts: ['observe'], unavailable: [{ start: 'block' }] }],
    ['a reason made of prose', { evaluationPoint: 'tool_call', allowedStarts: ['observe'], unavailable: [{ start: 'block', reason: 'the host cannot block this' }] }],
    ['a reason shaped like a path', { evaluationPoint: 'tool_call', allowedStarts: ['observe'], unavailable: [{ start: 'block', reason: 'c:/users/owner/workspace' }] }],
    ['a very long reason', { evaluationPoint: 'tool_call', allowedStarts: ['observe'], unavailable: [{ start: 'block', reason: `a${'_b'.repeat(200)}` }] }],
  ])('%s is not a judgement: null, never half a list', (_name, raw) => {
    expect(parsePolicyEnforcementOptions(raw), _name).toBeNull();
  });

  it('is not confused by inherited or __proto__ values', () => {
    const inherited = Object.create(TURN_END_WITH_PUSHBACK);
    expect(parsePolicyEnforcementOptions(inherited)).toBeNull();
    const hostile = JSON.parse('{"__proto__":{"evaluationPoint":"tool_call"},"evaluationPoint":"tool_call","allowedStarts":["observe","remind","block","pushback"],"unavailable":[]}');
    expect(parsePolicyEnforcementOptions(hostile)?.options.every((option) => option.offered)).toBe(true);
  });

  it('a reason the page has no sentence for falls back to the generic one', () => {
    expect(reasonKeyOf('host_capability_unavailable')).toBe('host_capability_unavailable');
    expect(reasonKeyOf('policy_artifact_unreadable')).toBe('unknown');
  });
});

describe('isLevelOffered', () => {
  const options = parsePolicyEnforcementOptions(TURN_END_WITH_PUSHBACK);

  it('follows the server', () => {
    if (options === null) throw new Error('fixture must parse');
    expect(isLevelOffered(options, 'observe')).toBe(true);
    expect(isLevelOffered(options, 'pushback')).toBe(true);
    expect(isLevelOffered(options, 'remind')).toBe(false);
    expect(isLevelOffered(options, 'block')).toBe(false);
    expect(isLevelOffered(options, 'block_hard')).toBe(false);
  });

  it('without a judgement every level is offered; the server still refuses what it must', () => {
    for (const option of EVERY_LEVEL_OFFERED.options) expect(isLevelOffered(null, option.start)).toBe(true);
  });
});

describe('EnforcementStartSelect', () => {
  function mount(options: ReturnType<typeof parsePolicyEnforcementOptions>, value = '', extra: { allowUnset?: boolean } = {}) {
    const onChange = vi.fn();
    render(createElement(EnforcementStartSelect, { value, onChange, options, ariaLabel: '起始力度', testId: 'start', ...extra }));
    return onChange;
  }

  it('lists every level; the refused ones stay visible with their reason and cannot be chosen', () => {
    const onChange = mount(parsePolicyEnforcementOptions(TURN_END_WITH_PUSHBACK));
    expect(optionStates(screen.getByTestId('start'))).toEqual([
      ['', false, '请选择…'],
      ['observe', false, '只观察'],
      ['remind', true, '提醒 · 在规则判定的时点无法生效'],
      ['block', true, '拦截 · 在规则判定的时点无法生效'],
      ['pushback', false, '要求补做'],
    ]);
    fireEvent.change(screen.getByTestId('start'), { target: { value: 'remind' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('start'), { target: { value: 'pushback' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]).toEqual(['pushback']);
  });

  it('states where the rule is checked once, under the list, and lists each refusal with its reason', () => {
    mount(parsePolicyEnforcementOptions(TURN_END_WITH_PUSHBACK));
    expect(screen.getByTestId('start-point').textContent).toBe('这条规则在一次回复结束后才检查，无法撤回已经发出的回复。');
    const reasons = screen.getByTestId('start-unoffered');
    expect(Array.from(reasons.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
      '提醒: 在规则判定的时点无法生效',
      '拦截: 在规则判定的时点无法生效',
    ]);
  });

  it('a reason it has no sentence for reads as "not offered", never as a raw code or prose', () => {
    mount({
      evaluationPoint: 'tool_call',
      options: [
        { start: 'observe', offered: true, reason: null },
        { start: 'remind', offered: false, reason: 'policy_artifact_unreadable' },
        { start: 'block', offered: true, reason: null },
        { start: 'pushback', offered: false, reason: null },
      ],
    });
    expect(optionStates(screen.getByTestId('start')).map(([value, , text]) => [value, text])).toEqual([
      ['', '请选择…'],
      ['observe', '只观察'],
      ['remind', '提醒 · 当前不可选'],
      ['block', '拦截'],
      ['pushback', '要求补做'],
    ]);
    expect(screen.getByTestId('start-point').textContent).toBe('这条规则在工具调用发生前检查，可以在操作执行之前处理。');
  });

  it('without a judgement it opens with the choose entry, refuses nothing, and states no check point', () => {
    mount(null);
    expect(optionStates(screen.getByTestId('start')).map(([value, disabled]) => [value, disabled])).toEqual([
      ['', false], ['observe', false], ['remind', false], ['block', false], ['pushback', false],
    ]);
    expect(screen.queryByTestId('start-point')).toBeNull();
    expect(screen.queryByTestId('start-unoffered')).toBeNull();
  });

  it('can drop the choose entry where a level is always selected', () => {
    mount(null, 'remind', { allowUnset: false });
    expect(optionStates(screen.getByTestId('start')).map(([value]) => value)).toEqual(['observe', 'remind', 'block', 'pushback']);
    expect((screen.getByTestId('start') as HTMLSelectElement).value).toBe('remind');
  });

  it('a value that is not a level is shown as nothing chosen', () => {
    mount(null, 'block_hard');
    expect((screen.getByTestId('start') as HTMLSelectElement).value).toBe('');
  });

  it('says the same in English', async () => {
    const { useTranslation } = await import('react-i18next');
    const i18n = useTranslation().i18n;
    await i18n.changeLanguage('en');
    mount(parsePolicyEnforcementOptions(TURN_END_WITH_PUSHBACK));
    expect(optionStates(screen.getByTestId('start'))).toEqual([
      ['', false, 'Choose…'],
      ['observe', false, 'Observe only'],
      ['remind', true, 'Remind · cannot act at the point where the rule is judged'],
      ['block', true, 'Block · cannot act at the point where the rule is judged'],
      ['pushback', false, 'Ask for a follow-up'],
    ]);
    expect(screen.getByTestId('start-point').textContent).toBe('This rule is checked after a reply has ended. A reply that was already sent cannot be taken back.');
  });
});
