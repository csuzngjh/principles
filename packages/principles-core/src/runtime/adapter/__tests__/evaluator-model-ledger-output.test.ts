import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// adapter-chain-mock-exempt: exercise real adapter paths without any provider request.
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
  taskId: 'eval-1', sourceArtificerArtifactId: 'artificer-1',
  evaluation: {
    decision: 'needs_revision', summary: 'Review complete', score: 0.7,
    strengths: [], concerns: ['One remaining issue'], requiredChanges: ['Fix retry'],
    priorRequirementStatuses: [{ id: 'req-1', status: 'resolved' }, { id: 'req-2', status: 'still_open' }],
  },
  sourceTrace: { artificerArtifactId: 'artificer-1' }, risks: [], generatedAt: '2026-12-27T00:00:00Z',
};

describe('Evaluator status-only model output via production adapter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('TEST_EVAL_LEDGER_API_KEY', 'unused-synthetic-key');
    mockGetModel.mockReturnValue({ id: 'anthropic/claude-sonnet-4' } as ReturnType<typeof getModel>);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['tool_call_first', 'json_mode_first'] as const)('%s accepts status-only repair verdict without fallback', async (outputPathStrategy) => {
    const tool = outputPathStrategy === 'tool_call_first';
    mockComplete.mockResolvedValue({
      content: tool
        ? [{ type: 'toolCall', id: 'call-1', name: 'record_evaluator_output', arguments: raw }]
        : [{ type: 'text', text: JSON.stringify(raw) }],
      role: 'assistant', stopReason: tool ? 'toolUse' : 'stop',
      api: 'openai-completions', provider: 'openrouter', model: 'anthropic/claude-sonnet-4',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    });
    const adapter = new PiAiRuntimeAdapter({
      provider: 'openrouter', model: 'anthropic/claude-sonnet-4',
      apiKeyEnv: 'TEST_EVAL_LEDGER_API_KEY', outputPathStrategy,
    });
    const handle = await adapter.startRun({
      agentSpec: { agentId: 'evaluator', schemaVersion: 'v1' },
      inputPayload: JSON.stringify({ previousEvaluation: { requirements: [{ id: 'req-1', statement: 'Fix timeout' }, { id: 'req-2', statement: 'Fix retry' }] } }),
      contextItems: [], timeoutMs: 60_000, outputSchemaRef: 'evaluator-output',
    });
    const { taskId: _taskId, ...stripped } = raw;
    expect((await adapter.fetchOutput(handle.runId))?.payload).toEqual(stripped);
    expect(mockComplete).toHaveBeenCalledTimes(1);
  });
});
