import { describe, expect, it } from 'vitest';
import { truncateInjectionToBudget } from '../size-guard.js';

const makeDirective = (id: string, body: string) =>
  `<directive id="${id}" source="runtime_v2_activation">\n${body}\n</directive>`;

describe('truncateInjectionToBudget 4-slot appendContext support', () => {
  it('omits appendContext in result for legacy 3-slot callers', () => {
    const result = truncateInjectionToBudget('sys', 'pre', 'app', {
      totalBudgetChars: 200,
    });
    expect(result.truncated).toBe(false);
    expect(Object.hasOwn(result, 'appendContext')).toBe(false);
  });

  it('counts appendContext in total budget and leaves it untouched when within budget', () => {
    const appCtx = [
      '<turn_dynamic_principles readonly="true" source="owner_approved">',
      makeDirective('dyn-1', 'Keep changes minimal.'),
      '</turn_dynamic_principles>',
    ].join('\n');

    const result = truncateInjectionToBudget('sys', '', '', {
      totalBudgetChars: 500,
      appendContext: appCtx,
    });

    expect(result.truncated).toBe(false);
    expect(result.appendContext).toBe(appCtx);
  });

  it('strips lowest-ranked tail directives whole-block-at-a-time before touching prependSystemContext', () => {
    const staticSys = `HEADER\n${makeDirective('pin-1', 'Always verify git status before pushing.')}`;
    const d1 = makeDirective('dyn-high', 'High-ranked dynamic principle body.');
    const d2 = makeDirective('dyn-low', 'Low-ranked dynamic principle body '.repeat(6).trim());
    const appCtx = [
      '<turn_dynamic_principles readonly="true" source="owner_approved">',
      d1,
      '',
      d2,
      '</turn_dynamic_principles>',
    ].join('\n');

    const budget = staticSys.length + appCtx.length - d2.length + 5;
    const result = truncateInjectionToBudget(staticSys, '', '', {
      totalBudgetChars: budget,
      appendContext: appCtx,
    });

    expect(result.truncated).toBe(true);
    expect(result.truncationLog).toContain('append_context_dynamic');
    expect(result.prependSystemContext).toBe(staticSys);
    expect(result.appendContext).toContain('id="dyn-high"');
    expect(result.appendContext).not.toContain('id="dyn-low"');
    // Never leaves a half-truncated directive
    expect((result.appendContext?.match(/<directive /g) ?? []).length).toBe(
      (result.appendContext?.match(/<\/directive>/g) ?? []).length,
    );
  });

  it('clears the empty appendContext wrapper once all dynamic directives are stripped', () => {
    const staticSys = `HEADER\n${makeDirective('pin-1', 'Always verify.')}`;
    const appCtx = [
      '<turn_dynamic_principles readonly="true" source="owner_approved">',
      makeDirective('dyn-1', 'x'.repeat(120)),
      'Self-report: use <directive id> in the summary.',
      '</turn_dynamic_principles>',
    ].join('\n');

    const result = truncateInjectionToBudget(staticSys, '', '', {
      totalBudgetChars: staticSys.length + appCtx.length - 50,
      appendContext: appCtx,
    });

    expect(result.truncated).toBe(true);
    expect(result.appendContext).toBe('');
    expect(result.prependSystemContext).toBe(staticSys);
    expect(result.truncationLog).toContain('append_context_dynamic');
  });

  it('strips compact <intent_anchor>...</intent_doc> block in fallback mode', () => {
    const compactIntent = `<intent_anchor>\nOwner-owned project intent.\n</intent_anchor>\n\n<intent_doc>\n${'x'.repeat(200)}\n</intent_doc>`;
    const result = truncateInjectionToBudget('sys', '', compactIntent, {
      totalBudgetChars: 80,
    });
    expect(result.truncated).toBe(true);
    expect(result.truncationLog).toContain('intent_block');
    expect(result.appendSystemContext).toBe('[stripped: intent_block]');
  });

  it('does not log intent_block when <intent_anchor> has no closing tag', () => {
    const broken = `<intent_anchor>\nunclosed intent block ${'y'.repeat(120)}`;
    const result = truncateInjectionToBudget('sys', '', broken, {
      totalBudgetChars: 40,
    });
    expect(result.truncationLog).not.toContain('intent_block');
  });
});
