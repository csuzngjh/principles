/**
 * Incident 2026-12-07 regression — fractional timeoutMs must never cross the
 * pi-ai/OpenAI SDK boundary.
 *
 * Root cause chain in production: the split-diagnostician parent budget uses a
 * monotonic clock (performance.now() — a float). `remainingParentBudgetMs()`
 * therefore returns fractional milliseconds, and when the remaining budget wins
 * the `Math.min(stageTimeout, remaining)` clamp it flows into StartRunInput.
 * pi-ai forwards the value verbatim into the OpenAI SDK `timeout` option, whose
 * `validatePositiveInteger` throws synchronously ("timeout must be an integer")
 * BEFORE any network I/O — and the adapter's text fallback then misclassifies
 * the crash as a provider timeout. The diag_router stage of pain
 * mcp_1796555542533 burned all 3 attempts in milliseconds without a single byte
 * leaving the machine, and the failure record read `provider_transient_timeout`.
 *
 * Fix under test:
 *   1. producer root — remainingParentBudgetMs() floors (base-peer-runner);
 *   2. boundary defense — the adapter floors the resolved effectiveTimeoutMs,
 *      the last PD-controlled point before the SDK.
 *
 * This file proves (2) end-to-end at the wire: a fractional StartRunInput
 * timeout must still result in exactly one well-formed HTTP request. Pre-fix,
 * the wire capture stays EMPTY because the SDK throws before sending.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import type { FetchFunction } from '@earendil-works/pi-ai';

type WireHandler = (body: Record<string, unknown>, url: string) => Response;

const wire = vi.hoisted(() => {
  const state: {
    requests: { url: string; body: Record<string, unknown> }[];
    handler: WireHandler | null;
  } = { requests: [], handler: null };
  return state;
});

vi.mock('../pi-ai-http-transport.js', async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  const fetchingFetch: FetchFunction = async (input, init) => {
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsed: Record<string, unknown> = rawBody.length > 0 ? JSON.parse(rawBody) : {};
    wire.requests.push({ url: String(input), body: parsed });
    const { handler } = wire;
    if (!handler) throw new Error('timeout-floor test bug: no wire handler armed');
    return handler(parsed, String(input));
  };
  return {
    ...actual,
    getPiAiFetchForApi: () => fetchingFetch,
  };
});

import { PiAiRuntimeAdapter } from '../pi-ai-runtime-adapter.js';
import {
  LearningLabActorActionV1Schema,
  LEARNING_LAB_ACTOR_ACTION_REF,
} from '../../learning-lab/actor-action-output.js';
import type { StartRunInput } from '../../runtime-protocol.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';

const API_KEY_ENV = 'TIMEOUT_FLOOR_TEST_KEY';
const DUMMY_KEY = 'offline-dummy-key-not-a-credential';

function sseTextResponse(text: string): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    {
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ];
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeAdapter(overrides: Record<string, unknown> = {}): { adapter: PiAiRuntimeAdapter } {
  const emitter = new StoreEventEmitter();
  const adapter = new PiAiRuntimeAdapter({
    provider: 'sensenova',
    model: 'deepseek-v4.1-flash',
    baseUrl: 'https://token.sensenova.cn/v1',
    apiKeyEnv: API_KEY_ENV,
    maxRetries: 0,
    timeoutMs: 30_000,
    eventEmitter: emitter,
    ...overrides,
  });
  return { adapter };
}

function makeInput(overrides: Partial<StartRunInput> = {}): StartRunInput {
  return {
    agentSpec: { agentId: 'learning-lab-actor', schemaVersion: 'v1' },
    taskRef: { taskId: 'timeout-floor-1' },
    inputPayload: 'Respond with one action.',
    contextItems: [],
    timeoutMs: 20_000,
    ...overrides,
  };
}

const VALID_ACTION_JSON = JSON.stringify({ type: 'proceed' });

beforeEach(() => {
  process.env[API_KEY_ENV] = DUMMY_KEY;
  wire.requests = [];
  wire.handler = null;
});

afterEach(() => {
  delete process.env[API_KEY_ENV];
  wire.handler = null;
});

describe('fractional timeoutMs never crosses the SDK boundary (incident 2026-12-07)', () => {
  it('fractional StartRunInput.timeoutMs still produces exactly one wire request', async () => {
    wire.handler = () => sseTextResponse(VALID_ACTION_JSON);
    const { adapter } = makeAdapter({ outputPathStrategy: 'json_mode_first' });
    // The exact shape the split-diagnostician parent-budget clamp produced in
    // production: integer-looking millisecond budget minus a float monotonic
    // clock reading.
    const fractionalRemainingBudget = 599_999.983;
    const handle = await adapter.startRun(
      makeInput({ outputSchemaRef: LEARNING_LAB_ACTOR_ACTION_REF, timeoutMs: fractionalRemainingBudget }),
    );
    const output = await adapter.fetchOutput(handle.runId);

    // Pre-fix: validatePositiveInteger threw inside the SDK before any network
    // I/O — this capture stayed empty and the run died mislabeled as a provider
    // timeout. Post-fix the floored integer crosses the boundary cleanly.
    expect(wire.requests).toHaveLength(1);
    expect(Value.Check(LearningLabActorActionV1Schema, output?.payload)).toBe(true);
  });

  it('integer timeoutMs keeps byte-identical behavior (no regression surface)', async () => {
    wire.handler = () => sseTextResponse(VALID_ACTION_JSON);
    const { adapter } = makeAdapter({ outputPathStrategy: 'json_mode_first' });
    const handle = await adapter.startRun(
      makeInput({ outputSchemaRef: LEARNING_LAB_ACTOR_ACTION_REF, timeoutMs: 20_000 }),
    );
    const output = await adapter.fetchOutput(handle.runId);

    expect(wire.requests).toHaveLength(1);
    expect(Value.Check(LearningLabActorActionV1Schema, output?.payload)).toBe(true);
  });
});
