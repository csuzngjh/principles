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
    expect(classifyAdaptivePromptInput({ ...prepared, currentUserMessage: '' }, ctx)).toEqual({kind: 'unavailable'});
    expect(classifyAdaptivePromptInput({ ...prepared, currentUserMessage: '[System] notice' }, ctx)).toEqual({kind: 'unavailable'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, trigger: 'cron' })).toEqual({kind: 'unavailable'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, trigger: 'subagent' })).toEqual({kind: 'unavailable'});
    expect(classifyAdaptivePromptInput(prepared, { ...ctx, sessionId: 'agent:a:subagent:b' })).toEqual({kind: 'unavailable'});
    const internal = { ...ctx, inputProvenance: { kind: 'internal_system' } };
    expect(classifyAdaptivePromptInput(prepared, internal)).toEqual({kind: 'unavailable'});
  });
  const candidate = (id: string, applicability?: string[]) => ({
    artifactId: id, activationId: id, principleId: id, text: id, applicability,
  });
  const target = candidate('deliver', ['verify delivery', '发布前检查']);
  const outgoing = candidate('draft', ['write documentation']);
  const unrelated = candidate('unrelated', ['check billing records']);
  const plan = { excludedByBudget: true, replacementByActivationId: new Map([[target.activationId, outgoing]]) };
  it('finds only a unique explicit relevant phrase and refuses unknown or matching displacement', () => {
    expect(selectContextRelevantGap('Please verify delivery', [target, unrelated], plan).target).toBe(target);
    expect(selectContextRelevantGap('发布前检查请继续', [target, unrelated], plan).target).toBe(target);
    expect(selectContextRelevantGap('Please verify delivery and write documentation', [target], plan).target).toBeUndefined();
    expect(selectContextRelevantGap('verify delivery and check billing records', [target, unrelated], plan).reason).toBe('ambiguous_context');
    expect(selectContextRelevantGap('verify deliveryman', [target], plan).target).toBeUndefined();
    expect(selectContextRelevantGap('verify delivery', [target], {...plan, replacementByActivationId: new Map([[target.activationId, candidate('unknown')]])}).target).toBeUndefined();
  });
});
