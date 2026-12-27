import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RolloutReviewerPromptBuilder } from '../../internalization/rollout-reviewer-prompt-builder.js';

// adapter-chain-mock-exempt: exercise production adapter tool/JSON schema paths without an external provider call.
vi.mock('@earendil-works/pi-ai/compat', () => ({
  getModel: vi.fn(),
  getProviders: vi.fn(() => ['openrouter']),
  getModels: vi.fn(() => []),
  completeSimple: vi.fn(),
}));
vi.mock('../../store/event-emitter.js', () => ({ storeEmitter: { emitTelemetry: vi.fn() } }));

import { getModel, completeSimple } from '@earendil-works/pi-ai/compat';
import { PiAiRuntimeAdapter } from '../pi-ai-runtime-adapter.js';

const mockComplete = vi.mocked(completeSimple);
const mockGetModel = vi.mocked(getModel);
const raw = {
  review: {
    decision: 'approve_rollout', summary: 'Review complete', confidence: 0.88,
    requiredChanges: [], rolloutRisks: ['Check rollout'], safetyChecks: ['Observe first use'],
  },
  risks: ['Single source evidence'],
};

describe('RolloutReviewer raw model output via production adapter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('TEST_ROLLOUT_API_KEY', 'unused-synthetic-key');
    mockGetModel.mockReturnValue({ id: 'anthropic/claude-sonnet-4' } as ReturnType<typeof getModel>);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['code_chain', 'tool_call_first'], ['code_chain', 'json_mode_first'],
    ['principle_semantic', 'tool_call_first'], ['principle_semantic', 'json_mode_first'],
  ] as const)('%s / %s passes without deterministic metadata or fallback', async (reviewMode, outputPathStrategy) => {
    const { message, systemPrompt } = new RolloutReviewerPromptBuilder().buildPrompt({
      taskId: 'task-' + 'x'.repeat(180), contextHash: 'ctx-1', reviewMode,
      ...(reviewMode === 'code_chain'
        ? { sourceEvaluatorArtifactId: 'evaluator-' + 'y'.repeat(180), evaluatorArtifact: { evaluation: { score: 0.9 } } }
        : { sourceScribeArtifactId: 'scribe-' + 'y'.repeat(180), scribeArtifact: { principleDraft: { title: 'principle' }, ownerRequirementGaps: [] } }),
    });
    const tool = outputPathStrategy === 'tool_call_first';
    mockComplete.mockResolvedValue({
      content: tool
        ? [{ type: 'toolCall', id: 'call-1', name: 'record_rollout_reviewer_output', arguments: raw }]
        : [{ type: 'text', text: JSON.stringify(raw) }],
      role: 'assistant', stopReason: tool ? 'toolUse' : 'stop',
      api: 'openai-completions', provider: 'openrouter', model: 'anthropic/claude-sonnet-4',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    });

    const adapter = new PiAiRuntimeAdapter({
      provider: 'openrouter', model: 'anthropic/claude-sonnet-4',
      apiKeyEnv: 'TEST_ROLLOUT_API_KEY', outputPathStrategy,
    });
    const handle = await adapter.startRun({
      agentSpec: { agentId: 'rollout_reviewer', schemaVersion: 'v1' },
      inputPayload: message, contextItems: [], timeoutMs: 60_000,
      outputSchemaRef: 'rollout-reviewer-output', systemPrompt,
    });
    expect((await adapter.fetchOutput(handle.runId))?.payload).toEqual(raw);
    expect(mockComplete).toHaveBeenCalledTimes(1);
    expect(systemPrompt).not.toContain('generatedAt');
    expect(systemPrompt).not.toContain('sourceTrace');
  });
});
