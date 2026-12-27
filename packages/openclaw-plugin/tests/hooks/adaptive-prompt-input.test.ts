import { describe, expect, it } from 'vitest';
import { classifyAdaptivePromptInput, selectContextRelevantGap } from '../../src/hooks/adaptive-prompt-input.js';

describe('OpenClaw advisory Adaptive input', () => {
  const ctx = { sessionId: 'test-session', trigger: 'user' };
  const prepared = { prompt: 'verify delivery', messages: [{ role: 'user', content: 'historical' }] };
  it('distinguishes explicit instructions from prepared context and never revives an explicit empty field', () => {
    expect(classifyAdaptivePromptInput(prepared, ctx)).toEqual({ kind: 'prepared_context', text: 'verify delivery' });
    expect(classifyAdaptivePromptInput({ ...prepared, currentUserMessage: 'new instruction' }, ctx)).toEqual({
      kind: 'unidentified_instruction', text: 'new instruction',
    });
    expect(classifyAdaptivePromptInput({ ...prepared, currentUserMessage: 'new instruction', currentUserMessageId: 'm-1' }, ctx)).toEqual({
      kind: 'identified_instruction', text: 'new instruction', id: 'm-1',
    });
    expect(classifyAdaptivePromptInput({ ...prepared, currentUserMessage: '' }, ctx)).toEqual({kind: 'unavailable', reason: 'no_message_text'});
    expect(classifyAdaptivePromptInput({ ...prepared, currentUserMessage: '[System] notice' }, ctx)).toEqual({kind: 'unavailable', reason: 'machine_generated_text'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, trigger: 'cron' })).toEqual({kind: 'unavailable', reason: 'non_user_trigger'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, trigger: 'subagent' })).toEqual({kind: 'unavailable', reason: 'non_user_trigger'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, sessionId: 'agent:a:subagent:b' })).toEqual({kind: 'unavailable', reason: 'minimal_trigger'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, sessionId: '  ' })).toEqual({kind: 'unavailable', reason: 'no_session_id'});
    const internal = { ...ctx, inputProvenance: { kind: 'internal_system' } };
    expect(classifyAdaptivePromptInput(prepared, internal)).toEqual({kind: 'unavailable', reason: 'provenance_not_external'});
  });
  const candidate = (id: string, applicability?: string[]) => ({
    artifactId: id, activationId: id, principleId: id, text: id, applicability,
  });
  const target = candidate('deliver', ['verify delivery', '发布前检查']);
  const outgoing = candidate('draft', ['write documentation']);
  const unrelated = candidate('unrelated', ['check billing records']);
  const plan = { excludedByBudget: true, replacementByActivationId: new Map<string, typeof outgoing>() };
  it('finds a unique explicit relevant phrase only for a feasible append', () => {
    expect(selectContextRelevantGap('Please verify delivery', [target, unrelated], plan).target).toBe(target);
    expect(selectContextRelevantGap('发布前检查请继续', [target, unrelated], plan).target).toBe(target);
    expect(selectContextRelevantGap('verify delivery and check billing records', [target, unrelated], plan).reason).toBe('ambiguous_context');
    expect(selectContextRelevantGap('verify deliveryman', [target], plan).target).toBeUndefined();
    const replacement = {...plan, replacementByActivationId: new Map([[target.activationId, outgoing]])};
    for (const prompt of ['verify delivery', 'Do not verify delivery', 'Previously verify delivery']) {
      expect(selectContextRelevantGap(prompt, [target], replacement)).toEqual({reason: 'no_appendable_gap'});
    }
  });
  it('allows two distinct explicit clauses for a local hint, never one generic fragment', () => {
    const complex = candidate('complex', ['核查迁移数据，确认备份文件']);
    expect(selectContextRelevantGap('先核查迁移数据；之后请确认备份文件', [complex], plan).target).toBe(complex);
    expect(selectContextRelevantGap('核查迁移数据', [complex], plan).target).toBeUndefined();
  });
});
