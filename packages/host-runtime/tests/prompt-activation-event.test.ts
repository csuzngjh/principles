import { describe, expect, it } from 'vitest';
import { buildRuntimeActivationsInjectedEvent } from '../src/prompt-activation-event.js';
import type { ActivePrinciplePromptResult } from '../src/active-principle-prompt.js';

function makePrompt(overrides: Partial<ActivePrinciplePromptResult> = {}): ActivePrinciplePromptResult {
  return {
    additionalContext: 'directive-text',
    principleIds: ['P-001', 'P-002'],
    activationIds: ['A-001', 'A-002'],
    artifactIds: ['R-001', 'R-002'],
    warnings: ['warning-one'],
    budget: 4000,
    truncated: true,
    selectionPolicy: 'fair_rotation_v1',
    eligibleCount: 4,
    rotationStartIndex: 2,
    selectionRoundOrdinal: 7,
    droppedActivationIds: ['A-dropped'],
    oversizedActivationIds: ['A-oversized'],
    budgetCapacitySource: 'host_effective_window',
    budgetCapacityStatus: 'confirmed',
    budgetContextWindowTokens: 128000,
    budgetPolicyVersion: 'model-aware-v1',
    budgetFallbackReason: undefined,
    ...overrides,
  };
}

describe('buildRuntimeActivationsInjectedEvent', () => {
  it('maps the standard injection fields from the shared prompt result', () => {
    const event = buildRuntimeActivationsInjectedEvent({
      prompt: makePrompt(),
      workspaceDir: 'D:/workspace',
      sessionId: 'session-1',
      hostKind: 'codex',
      runId: 'turn-1',
      hookInvocationId: 'hook-1',
      eventId: 'event-1',
      selectionRoundOrdinal: 7,
      selectionRoundSource: 'session_user_turn_ordinal',
    });

    expect(event).toEqual({
      eventId: 'event-1',
      hookInvocationId: 'hook-1',
      sessionId: 'session-1',
      workspaceDir: 'D:/workspace',
      hostKind: 'codex',
      runId: 'turn-1',
      principleIds: ['P-001', 'P-002'],
      activationIds: ['A-001', 'A-002'],
      artifactIds: ['R-001', 'R-002'],
      injectedCount: 2,
      skippedWarnings: ['warning-one'],
      injectedCharCount: 'directive-text'.length,
      budget: 4000,
      v2Truncated: true,
      selectionPolicy: 'fair_rotation_v1',
      eligibleCount: 4,
      rotationStartIndex: 2,
      selectionRoundOrdinal: 7,
      selectionRoundSource: 'session_user_turn_ordinal',
      droppedActivationIds: ['A-dropped'],
      oversizedActivationIds: ['A-oversized'],
      budgetPolicyVersion: 'model-aware-v1',
      budgetCapacitySource: 'host_effective_window',
      budgetCapacityStatus: 'confirmed',
      budgetContextWindowTokens: 128000,
    });
  });

  it.each([false, true])('preserves lexical receipt inheritance=%s on the delivered event', (inheritedContinuation) => {
    const event = buildRuntimeActivationsInjectedEvent({
      prompt: makePrompt({ tieredSelection: {
        mode: 'scored_tiered', cacheLookup: 'hit_ok', refreshScheduled: false,
        refreshReason: 'local_lexical', scorerBackend: 'local_lexical', inheritedContinuation,
        alwaysOnIncludedIds: [], alwaysOnOverflowIds: [], withheld: [],
      } }),
      workspaceDir: 'D:/workspace', sessionId: 'session-1',
    });
    expect(event.scorerBackend).toBe('local_lexical');
    expect(event.inheritedContinuation).toBe(inheritedContinuation);
  });

  it('adds the empty-injection skip reason only when explicitly requested', () => {
    const prompt = makePrompt({
      additionalContext: '',
      principleIds: [],
      activationIds: [],
      artifactIds: [],
    });

    const withoutFlag = buildRuntimeActivationsInjectedEvent({
      prompt,
      workspaceDir: 'D:/workspace',
      sessionId: 'session-1',
      eventId: 'event-no-flag',
    });
    expect(Object.hasOwn(withoutFlag, 'skipReason')).toBe(false);
    expect(Object.hasOwn(withoutFlag, 'nextAction')).toBe(false);

    const withFlag = buildRuntimeActivationsInjectedEvent({
      prompt,
      workspaceDir: 'D:/workspace',
      sessionId: 'session-1',
      eventId: 'event-with-flag',
      includeEmptySkipReason: true,
    });
    expect(withFlag.skipReason).toBe('no_validated_activations');
    expect(withFlag.nextAction).toBe('check activations table for prompt channel rows with validated artifacts');
  });

  it('omits empty diagnostic arrays and a null budget context window', () => {
    const event = buildRuntimeActivationsInjectedEvent({
      prompt: makePrompt({
        droppedActivationIds: [],
        oversizedActivationIds: [],
        budgetContextWindowTokens: null,
      }),
      workspaceDir: 'D:/workspace',
      sessionId: 'session-1',
      eventId: 'event-omissions',
    });

    expect(Object.hasOwn(event, 'droppedActivationIds')).toBe(false);
    expect(Object.hasOwn(event, 'oversizedActivationIds')).toBe(false);
    expect(Object.hasOwn(event, 'budgetContextWindowTokens')).toBe(false);
  });

  it('uses hasOwn selection overrides so late fallback can clear prompt selection metadata', () => {
    const event = buildRuntimeActivationsInjectedEvent({
      prompt: makePrompt(),
      workspaceDir: 'D:/workspace',
      sessionId: 'session-1',
      eventId: 'event-cleared-selection',
      selectionRoundOrdinal: 7,
      selectionRoundSource: 'session_user_turn_ordinal',
      selectionOverrides: {
        selectionPolicy: undefined,
        rotationStartIndex: undefined,
        selectionRoundOrdinal: undefined,
      },
    });

    expect(Object.hasOwn(event, 'selectionPolicy')).toBe(false);
    expect(Object.hasOwn(event, 'rotationStartIndex')).toBe(false);
    expect(Object.hasOwn(event, 'selectionRoundOrdinal')).toBe(false);
    expect(Object.hasOwn(event, 'selectionRoundSource')).toBe(false);
    expect(event.eligibleCount).toBe(4);
    expect(event.droppedActivationIds).toEqual(['A-dropped']);
  });
});
