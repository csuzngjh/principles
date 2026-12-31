import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  ToolCallEventDataSchema,
  RuntimePromptActivationsInjectedEventDataSchema,
} from '../types/event-types.js';

describe('PRI-750 receipt chain event fields (runId / toolCallId)', () => {
  it('tool_call data accepts runId + toolCallId when present', () => {
    const input = { toolName: 'edit', runId: 'run-abc', toolCallId: 'call-123' };
    expect(Value.Check(ToolCallEventDataSchema, input)).toBe(true);
  });

  it('tool_call data stays compatible when runId/toolCallId are absent', () => {
    expect(Value.Check(ToolCallEventDataSchema, { toolName: 'edit', error: 'boom', exitCode: 1 })).toBe(true);
  });

  it('runtime_v2_prompt_activations_injected accepts runId when present and stays compatible when absent', () => {
    const base = {
      sessionId: 'sess-1',
      workspaceDir: '/ws',
      principleIds: [],
      activationIds: [],
      artifactIds: [],
      injectedCount: 0,
      skippedWarnings: [],
      injectedCharCount: 0,
      budget: 2000,
    };
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, { ...base, runId: 'turn-1' })).toBe(true);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, base)).toBe(true);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, { ...base, hostKind: 'codex', eventId: 'evt-1' })).toBe(true);
  });

  it('PRI-904: accepts the fair-rotation observability fields and stays compatible without them', () => {
    const base = {
      sessionId: 'sess-1',
      workspaceDir: '/ws',
      principleIds: ['p1'],
      activationIds: ['act_1'],
      artifactIds: ['art_1'],
      injectedCount: 1,
      skippedWarnings: [],
      injectedCharCount: 208,
      budget: 2000,
    };
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, base)).toBe(true);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base,
      runId: 'run-42',
      selectionPolicy: 'fair_rotation_v1',
      eligibleCount: 16,
      rotationStartIndex: 7,
      droppedActivationIds: ['act_10', 'act_11'],
      oversizedActivationIds: [],
    })).toBe(true);
    // Unknown policy literals are rejected (wire shape stays closed).
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base,
      selectionPolicy: 'random_shuffle_v9',
    })).toBe(false);
  });

  it('accepts only the closed scorer backend set and boolean inheritance facts', () => {
    const base = {
      sessionId: 'sess-1', workspaceDir: '/ws', principleIds: [], activationIds: [], artifactIds: [],
      injectedCount: 0, skippedWarnings: [], injectedCharCount: 0, budget: 2000,
    };
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, base)).toBe(true);
    for (const scorerBackend of ['decisions', 'local_llm', 'local_lexical', 'local_symbolic']) {
      expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, { ...base, scorerBackend, inheritedContinuation: false })).toBe(true);
    }
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, { ...base, scorerBackend: 'unknown' })).toBe(false);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, { ...base, inheritedContinuation: 'true' })).toBe(false);
  });

  it('PRI-904: diagnostic id lists are schema-bounded at 16 entries', () => {
    const base = {
      sessionId: 'sess-1',
      workspaceDir: '/ws',
      principleIds: [],
      activationIds: [],
      artifactIds: [],
      injectedCount: 0,
      skippedWarnings: [],
      injectedCharCount: 0,
      budget: 2000,
    };
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `act_${i}`);
    // 16 (the producer cap) is valid; 17 violates the wire contract.
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base, droppedActivationIds: ids(16), oversizedActivationIds: ids(16),
    })).toBe(true);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base, droppedActivationIds: ids(17),
    })).toBe(false);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base, oversizedActivationIds: ids(17),
    })).toBe(false);
  });

  it('PRI-904: round provenance is carried by the schema (ordinal + source)', () => {
    const base = {
      sessionId: 'sess-1', workspaceDir: '/ws', principleIds: [], activationIds: [], artifactIds: [],
      injectedCount: 0, skippedWarnings: [], injectedCharCount: 0, budget: 2000,
    };
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base, selectionPolicy: 'fair_rotation_v1', rotationStartIndex: 3,
      selectionRoundOrdinal: 19, selectionRoundSource: 'session_user_turn_ordinal',
    })).toBe(true);
    expect(Value.Check(RuntimePromptActivationsInjectedEventDataSchema, {
      ...base, selectionRoundSource: 'somewhere_else',
    })).toBe(false);
  });
});
