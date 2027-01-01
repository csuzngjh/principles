import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startFakeOpenAi } from './helpers/loopback-openai.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDRuntimeError, PiAiRuntimeAdapter } from '@principles/core/runtime';
import {
  createSignalLlmClassifier,
  SIGNAL_CLASSIFICATION_SCHEMA_REF,
} from '../src/signal-classifier.js';

/**
 * Real-adapter contract for the Stage-2 classifier (review finding P1).
 *
 * Before the fix the classifier requested the retired `signal-classification-output-v1`
 * ref; the registry only owns v2, so PiAiRuntimeAdapter failed loud with
 * `output_invalid` and the classifier's catch turned that into `null` — Stage 2
 * silently stopped classifying in production while unit tests stayed green.
 *
 * These assertions use the REAL PiAiRuntimeAdapter + REAL registry against a local
 * OpenAI-compatible endpoint (no adapter/registry mocks), and prove:
 *   1. the production request carries the v2 ref (response_format name == v2 ref),
 *   2. the retired v1 ref is rejected by the adapter (fail loud, no silent null),
 *   3. both contract outcomes (`correction` / `none`) resolve end to end.
 *
 * The OpenClaw plugin, the Codex worker and the WorkBuddy worker all consume this
 * same factory, so this one contract covers the shared production path.
 */

const API_KEY_ENV = 'PD_TEST_SIGNAL_CLASSIFIER_KEY';
const MODEL = 'pd-test-model';

const CORRECTION_PAYLOAD = JSON.stringify({
  is_feedback: true,
  type: 'correction',
  confidence: 0.97,
  reason: '用户明确指出 AI 不应直接替其做决定',
});
const NONE_PAYLOAD = JSON.stringify({
  is_feedback: false,
  type: 'none',
  confidence: 0.9,
  reason: '普通任务指令',
});

describe('Stage-2 classifier schema contract (real adapter)', () => {
  let workspaceDir: string;
  let previousKey: string | undefined;

  it('reports only service outages to the requesting call and preserves null for other callers', async () => {
    const classify = createSignalLlmClassifier({
      provider: 'pd-test-provider', model: MODEL, apiKeyEnv: API_KEY_ENV, baseUrl: 'http://127.0.0.1:1', timeoutMs: 5000,
    }, workspaceDir);
    const onUnavailable = vi.fn();
    const start = vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun');
    try {
      for (const error of [
        new PDRuntimeError('rate_limit', '429'),
        new PDRuntimeError('execution_failed', 'connect ECONNREFUSED'),
        new PDRuntimeError('execution_failed', 'LLM completion failed: provider request failed', {
          providerEvidence: 'Error: connect ECONNREFUSED 127.0.0.1:443',
        }),
        new PDRuntimeError('execution_failed', 'LLM completion failed: Connection error.'),
        new PDRuntimeError('input_invalid', 'model is not ready'),
        new PDRuntimeError('execution_failed', 'provider', { providerErrorClass: 'provider_upstream' }),
        new PDRuntimeError('timeout', 'deadline'),
        new PDRuntimeError('execution_failed', 'Configured runtime unavailable before a model response', {
          profileAvailabilityFailure: 'network_unavailable', statusUnknown: true,
        }),
        new PDRuntimeError('execution_failed', 'Configured runtime unavailable before a model response', {
          profileAvailabilityFailure: 'endpoint_unavailable', httpStatus: 404,
        }),
        new PDRuntimeError('execution_failed', 'untyped endpoint failure', { httpStatus: 404 }),
        new PDRuntimeError('execution_failed', 'unknown availability failure', { profileAvailabilityFailure: 'unknown' }),
        new PDRuntimeError('execution_failed', 'failure after model response', {
          profileAvailabilityFailure: 'network_unavailable', modelResponseObserved: true,
        }),
        new PDRuntimeError('execution_failed', 'one request budget already spent', {
          profileAvailabilityFailure: 'endpoint_unavailable', singleRequestBudgetExhausted: true,
        }),
        new PDRuntimeError('input_invalid', 'authorization failed', { providerErrorClass: 'provider_auth', httpStatus: 401 }),
        new PDRuntimeError('input_invalid', 'billing quota refused', { providerErrorClass: 'provider_quota', httpStatus: 429 }),
        new PDRuntimeError('output_invalid', 'model is not ready'),
        new PDRuntimeError('input_invalid', 'invalid schema'),
      ]) {
        start.mockRejectedValueOnce(error);
        expect(await classify('test', { onUnavailable })).toBeNull();
      }
      start.mockRejectedValueOnce(new PDRuntimeError('timeout', 'deadline'));
      expect(await classify('test')).toBeNull();
      expect(onUnavailable.mock.calls.flat()).toEqual([
        'rate_limit', 'connection', 'connection', 'connection', 'model_not_ready', 'upstream', 'timeout',
        'connection', 'runtime_unavailable',
      ]);
    } finally {
      start.mockRestore();
    }
  });

  beforeAll(() => {
    workspaceDir = mkdtempSync(path.join(os.tmpdir(), 'pd-signal-contract-'));
    previousKey = process.env[API_KEY_ENV];
    process.env[API_KEY_ENV] = 'test-key';
  });

  afterAll(() => {
    if (previousKey === undefined) delete process.env[API_KEY_ENV];
    else process.env[API_KEY_ENV] = previousKey;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('production classifier requests the v2 ref and returns correction + none', async () => {
    const fake = await startFakeOpenAi([CORRECTION_PAYLOAD, NONE_PAYLOAD]);
    const logged: string[] = [];
    try {
      const classifier = createSignalLlmClassifier(
        {
          provider: 'pd-test-provider',
          model: MODEL,
          apiKeyEnv: API_KEY_ENV,
          timeoutMs: 5_000,
          baseUrl: fake.baseUrl,
        },
        workspaceDir,
        { log: (event, detail) => logged.push(`${event}:${detail}`) },
      );

      const correction = await classifier('这是错的，不要自作主张');
      expect(correction).toEqual({
        is_feedback: true,
        type: 'correction',
        confidence: 0.97,
        reason: '用户明确指出 AI 不应直接替其做决定',
      });

      const none = await classifier('把这份文件重命名一下');
      expect(none).toEqual({
        is_feedback: false,
        type: 'none',
        confidence: 0.9,
        reason: '普通任务指令',
      });

      // The adapter received the schema the classifier declared, not a stale v1.
      expect(fake.requests).toHaveLength(2);
      for (const request of fake.requests) {
        const responseFormat = request.response_format as
          | { json_schema?: { name?: string } }
          | undefined;
        expect(responseFormat?.json_schema?.name).toBe(SIGNAL_CLASSIFICATION_SCHEMA_REF);
        expect(JSON.stringify(request)).not.toContain('signal-classification-output-v1');
      }
      expect(logged.some((event) => event.startsWith('SIGNAL_LLM_FAILED'))).toBe(false);
    } finally {
      await fake.close();
    }
  });

  it.each([
    {
      name: 'disconnected socket',
      response: { disconnect: true } as const,
      profileReason: 'network_unavailable',
      outageReason: 'connection',
    },
    {
      name: 'missing endpoint/model (HTTP 404)',
      response: { status: 404, body: JSON.stringify({ error: { message: 'model not found', code: 'model_not_found' } }) },
      profileReason: 'endpoint_unavailable',
      outageReason: 'runtime_unavailable',
    },
  ])('preserves real adapter availability reason after both configured profiles fail: $name', async ({ response, profileReason, outageReason }) => {
    // Synthetic loopback wire; the production Pi adapter and its configured
    // fallback execute for real, never a remote model or a mocked startRun.
    const primaryResponses: Array<typeof response | string> = [response];
    const primary = await startFakeOpenAi(primaryResponses);
    const backup = await startFakeOpenAi([response]);
    const logged: string[] = [];
    const unavailable = vi.fn();
    try {
      const classifier = createSignalLlmClassifier({
        runtimeProfileId: 'primary',
        provider: 'pd-test-provider', model: MODEL, apiKeyEnv: API_KEY_ENV,
        timeoutMs: 5_000, baseUrl: primary.baseUrl,
        fallbackProfiles: [{
          runtimeProfileId: 'backup', provider: 'pd-test-provider', model: MODEL,
          apiKeyEnv: API_KEY_ENV, baseUrl: backup.baseUrl,
        }],
      }, workspaceDir, { log: (event, detail) => logged.push(`${event}:${detail}`) });
      expect(await classifier('这是错的，不要自作主张', { onUnavailable: unavailable })).toBeNull();
      expect(unavailable.mock.calls).toEqual([[outageReason]]);
      expect(primary.requests.length).toBeGreaterThan(0);
      const failures = logged.filter((entry) => entry.startsWith('runtime_profile_attempt:') && entry.includes('"status":"unavailable"'));
      // A destroyed TCP socket can surface as a generic SDK exception
      // instead of a resolved AssistantMessage on some Node/SDK versions.
      // This smoke test verifies the callback for that separate path as well;
      // the actual structured network/fallback contract has its own deterministic
      // adapter regression in configured-profile-failover.test.ts.
      if ('disconnect' in response && backup.requests.length === 0) {
        const genericConnectionFailure = logged.find((entry) =>
          entry.startsWith('SIGNAL_LLM_FAILED:') && entry.includes('LLM completion failed:'));
        expect(genericConnectionFailure, JSON.stringify({ failures, primaryRequests: primary.requests.length })).toBeDefined();
        expect(failures).toEqual([]);
        console.info('Synthetic socket smoke: SDK threw a generic connection failure before configured-profile classification.', genericConnectionFailure);
      } else {
        expect(backup.requests.length).toBeGreaterThan(0);
        expect(failures).toHaveLength(2);
        expect(failures.every((entry) => entry.includes(`"reason":"${profileReason}"`))).toBe(true);
        expect(failures[0]).toContain('"profileId":"primary"');
        expect(failures[1]).toContain('"profileId":"backup"');
      }

      // Keep the outage persistent for the whole first invocation, regardless
      // of lower-level SDK connection retries. Recover only after it settled.
      const primaryBefore = primary.requests.length;
      const backupBefore = backup.requests.length;
      primaryResponses.push(CORRECTION_PAYLOAD);
      const recovered = await classifier('这是错的，不要自作主张', { onUnavailable: unavailable });
      expect(recovered).toEqual(JSON.parse(CORRECTION_PAYLOAD));
      expect(unavailable.mock.calls).toEqual([[outageReason]]);
      expect(primary.requests.length).toBe(primaryBefore + 1);
      expect(backup.requests.length).toBe(backupBefore);
    } finally {
      await Promise.all([primary.close(), backup.close()]);
    }
  });

  it('the retired v1 ref fails loud in the real adapter instead of degrading silently', async () => {
    const adapter = new PiAiRuntimeAdapter({
      provider: 'pd-test-provider',
      model: MODEL,
      apiKeyEnv: API_KEY_ENV,
      timeoutMs: 5_000,
      baseUrl: 'http://127.0.0.1:1/v1',
      workspace: workspaceDir,
      outputPathStrategy: 'json_mode_first',
      maxRepairAttempts: 1,
    });

    await expect(adapter.startRun({
      agentSpec: { agentId: 'signal-collector', schemaVersion: '1' },
      inputPayload: { prompt: '分类这条消息' },
      contextItems: [],
      outputSchemaRef: 'signal-classification-output-v1',
    })).rejects.toThrow('Unknown outputSchemaRef: signal-classification-output-v1');
  });
});
