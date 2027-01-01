import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';

// Only the SDK transport seam is scripted. The actual Pi adapter, model
// profile router, structured-output ladder, deadlines and registry all run.
const catalog = vi.hoisted(() => new Map<string, unknown>());
const sdk = vi.hoisted(() => ({ errors: [] as Array<Error | null | { delayMs: number; error: Error }>, calls: [] as string[] }));
vi.mock('@earendil-works/pi-ai/compat', async importActual => {
  const actual = await importActual<typeof import('@earendil-works/pi-ai/compat')>();
  return {
    ...actual,
    getModel: (provider: string, model: string) =>
      provider === 'faux' ? catalog.get(model) : actual.getModel(provider as never, model as never),
    getProviders: () => ['faux', ...actual.getProviders()],
    completeSimple: async (...args: Parameters<typeof actual.completeSimple>) => {
      sdk.calls.push(args[0].id);
      const failure = sdk.errors.shift();
      if (failure instanceof Error) throw failure;
      if (failure) {
        await new Promise(resolve => setTimeout(resolve, failure.delayMs));
        throw failure.error;
      }
      return actual.completeSimple(...args);
    },
  };
});
import { registerFauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/compat';
import { PiAiRuntimeAdapter, type OutputPathStrategy } from '../../adapter/pi-ai-runtime-adapter.js';
import { transportAvailability, type ProfileFailoverEvent } from '../../adapter/profile-failover.js';

const primary = { runtimeProfileId: 'primary', provider: 'faux', model: 'local', apiKeyEnv: 'PD_SDK_THROW_PRIMARY' };
const backup = { runtimeProfileId: 'backup', provider: 'faux', model: 'backup', apiKeyEnv: 'PD_SDK_THROW_BACKUP' };
const input = {
  agentSpec: { agentId: 'signal-collector', schemaVersion: 'v1' },
  inputPayload: 'synthetic correction', contextItems: [], timeoutMs: 5_000,
  outputSchemaRef: 'signal-classification-output',
};
const verdict = { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'synthetic correction' };

// Actual Node22 CI diagnostic from #3414's synthetic socket smoke.
const undiciSocketClosed = 'Connection error.: other side closed (UND_ERR_SOCKET)';

async function socketEndpoint(disconnect: boolean) {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests += 1;
      if (disconnect) {
        req.socket.destroy();
        return;
      }
      const base = { id: 'synthetic', object: 'chat.completion.chunk', created: 1, model: 'pd-test-model' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        ...base, choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify(verdict) }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('loopback server did not bind');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests: () => requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.();
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}

describe('configured profile failover for thrown SDK transport exceptions', () => {
  let registration: ReturnType<typeof registerFauxProvider>;
  let root: string;
  let events: ProfileFailoverEvent[];

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'pd-sdk-transport-'));
    vi.stubEnv('PD_EXPERIMENT_ROOT', root);
    vi.stubEnv(primary.apiKeyEnv, 'synthetic-primary');
    vi.stubEnv(backup.apiKeyEnv, 'synthetic-backup');
    registration = registerFauxProvider({ models: [{ id: 'local' }, { id: 'backup' }] });
    catalog.set('local', registration.getModel('local'));
    catalog.set('backup', registration.getModel('backup'));
    sdk.calls.length = 0;
    sdk.errors.length = 0;
    events = [];
  });

  afterEach(() => {
    registration.unregister();
    catalog.clear();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function adapter(outputPathStrategy: OutputPathStrategy, options: { withBackup?: boolean; singleRequest?: boolean } = {}) {
    return new PiAiRuntimeAdapter({
      ...primary, workspace: root,
      ...(options.withBackup === false ? {} : { fallbackProfiles: [backup] }),
      ...(options.singleRequest === true ? { singleRequest: true } : {}),
      maxRetries: 0, maxRepairAttempts: 0, outputPathStrategy,
      onProfileFailover: event => events.push(event),
    });
  }

  it.each(['json_mode_first', 'tool_call_first', 'free_form_only'] as const)(
    'routes pre-response thrown connection failure directly to the authorized backup (%s)',
    async (strategy) => {
      sdk.errors.push(new Error('Connection error.'));
      const response = strategy === 'tool_call_first'
        ? fauxAssistantMessage([fauxToolCall('record_signal_classification_output', verdict)], { stopReason: 'toolUse' })
        : fauxAssistantMessage(JSON.stringify(verdict));
      registration.setResponses([response, response]);
      const runtime = adapter(strategy);
      const handle = await runtime.startRun(input);
      expect((await runtime.fetchOutput(handle.runId))?.payload).toEqual(verdict);
      // Do not retry the known-dead primary via the JSON/tool/free-form ladder.
      expect(sdk.calls).toEqual(['local', 'backup']);
      expect(events.map(event => [event.profileId, event.status, event.reason])).toEqual([
        ['primary', 'unavailable', 'network_unavailable'],
        ['backup', 'selected', undefined],
      ]);
      // The next invocation prefers the configured primary again.
      const recovered = await runtime.startRun(input);
      expect((await runtime.fetchOutput(recovered.runId))?.payload).toEqual(verdict);
      expect(sdk.calls).toEqual(['local', 'backup', 'local']);
    },
  );

  it('recognizes the exact observed Undici socket-closure AssistantMessage and calls the authorized backup', async () => {
    registration.setResponses([
      { ...fauxAssistantMessage(''), content: [], stopReason: 'error', errorMessage: undiciSocketClosed },
      fauxAssistantMessage(JSON.stringify(verdict)),
    ]);
    const runtime = adapter('json_mode_first');
    const handle = await runtime.startRun(input);
    expect((await runtime.fetchOutput(handle.runId))?.payload).toEqual(verdict);
    expect(sdk.calls).toEqual(['local', 'backup']);
    expect(events.map(event => [event.profileId, event.status, event.reason])).toEqual([
      ['primary', 'unavailable', 'network_unavailable'],
      ['backup', 'selected', undefined],
    ]);
  });

  it('routes an actual disconnected Node loopback socket to a separate authorized healthy endpoint', async () => {
    const disconnected = await socketEndpoint(true);
    const healthy = await socketEndpoint(false);
    try {
      const runtime = new PiAiRuntimeAdapter({
        ...primary, workspace: root, provider: 'pd-loopback-provider', model: 'pd-test-model',
        baseUrl: disconnected.baseUrl,
        fallbackProfiles: [{
          ...backup, provider: 'pd-loopback-provider', model: 'pd-test-model', baseUrl: healthy.baseUrl,
        }],
        maxRetries: 0, maxRepairAttempts: 0, outputPathStrategy: 'json_mode_first',
        onProfileFailover: event => events.push(event),
      });
      const handle = await runtime.startRun(input);
      expect((await runtime.fetchOutput(handle.runId))?.payload).toEqual(verdict);
      expect(disconnected.requests()).toBeGreaterThan(0);
      expect(healthy.requests()).toBe(1);
      expect(events.map(event => [event.profileId, event.status, event.reason])).toEqual([
        ['primary', 'unavailable', 'network_unavailable'],
        ['backup', 'selected', undefined],
      ]);
    } finally {
      await Promise.all([disconnected.close(), healthy.close()]);
    }
  });

  it('does not interpret incidental or status-bearing socket-like text as a new network outage', () => {
    expect(transportAvailability(undiciSocketClosed)).toBe('network_unavailable');
    expect(transportAvailability(`model mentioned ${undiciSocketClosed}`)).toBeUndefined();
    expect(transportAvailability(`${undiciSocketClosed} in output`)).toBeUndefined();
    expect(transportAvailability('Connection error.: other side closed (UND_ERR_OTHER)')).toBeUndefined();
    expect(transportAvailability('Connection error.: different failure (UND_ERR_SOCKET)')).toBeUndefined();
    expect(transportAvailability(undiciSocketClosed, 401)).toBeUndefined();
    expect(transportAvailability(`${undiciSocketClosed} insufficient balance`, 429)).toBeUndefined();
    expect(transportAvailability(undiciSocketClosed, 429)).toBe('rate_limit'); // existing status policy
  });

  it.each([
    { message: `provider body mentions ${undiciSocketClosed}`, category: 'execution_failed' },
    { message: `401: ${undiciSocketClosed}`, category: 'input_invalid' },
    { message: `429 insufficient balance: ${undiciSocketClosed}`, category: 'input_invalid' },
  ])('does not treat a resolved nonavailability AssistantMessage as a socket outage: $message', async ({ message, category }) => {
    registration.setResponses([
      { ...fauxAssistantMessage(''), content: [], stopReason: 'error', errorMessage: message },
      fauxAssistantMessage(JSON.stringify(verdict)),
    ]);
    await expect(adapter('free_form_only').startRun(input)).rejects.toMatchObject({ category });
    expect(sdk.calls).toEqual(['local']);
    expect(events).toEqual([]);
  });

  it('does not route away after a real partial response even with the exact socket-closure message', async () => {
    registration.setResponses([
      { ...fauxAssistantMessage('partial model output'), stopReason: 'error', errorMessage: undiciSocketClosed },
      fauxAssistantMessage(JSON.stringify(verdict)),
    ]);
    await expect(adapter('free_form_only').startRun(input)).rejects.toMatchObject({
      details: { modelResponseObserved: true },
    });
    expect(sdk.calls).toEqual(['local']);
    expect(events).toEqual([]);
  });

  it('preserves the structured error when both configured routes really fail before output', async () => {
    sdk.errors.push(new Error('Connection error.'), Object.assign(new Error('404 model not found'), { status: 404 }));
    await expect(adapter('json_mode_first').startRun(input)).rejects.toMatchObject({
      category: 'execution_failed', details: { profileAvailabilityFailure: 'endpoint_unavailable', httpStatus: 404 },
    });
    expect(sdk.calls).toEqual(['local', 'backup']);
    expect(events.map(event => [event.profileId, event.status, event.reason])).toEqual([
      ['primary', 'unavailable', 'network_unavailable'],
      ['backup', 'unavailable', 'endpoint_unavailable'],
    ]);
  });

  it('does not invent a backup when none is configured', async () => {
    sdk.errors.push(new Error('Connection error.'));
    await expect(adapter('free_form_only', { withBackup: false }).startRun(input)).rejects.toMatchObject({ category: 'execution_failed' });
    expect(sdk.calls).toEqual(['local']);
    expect(events).toEqual([]);
  });

  it('does not make a request using an unavailable backup credential', async () => {
    vi.stubEnv(backup.apiKeyEnv, undefined);
    sdk.errors.push(new Error('Connection error.'));
    await expect(adapter('free_form_only').startRun(input)).rejects.toMatchObject({ category: 'runtime_unavailable' });
    expect(sdk.calls).toEqual(['local']);
    expect(events.map(event => [event.profileId, event.status, event.reason])).toEqual([
      ['primary', 'unavailable', 'network_unavailable'],
      ['backup', 'unavailable', 'runtime_unavailable'],
    ]);
  });

  it('does not call a backup after a single-request dispatch spends its budget', async () => {
    sdk.errors.push(new Error('Connection error.'));
    await expect(adapter('free_form_only', { singleRequest: true }).startRun(input)).rejects.toMatchObject({
      details: { singleRequestBudgetExhausted: true },
    });
    expect(sdk.calls).toEqual(['local']);
    expect(events).toEqual([]);
  });

  it('does not restart on another model after a real response was observed, even if the next output path throws', async () => {
    registration.setResponses([fauxAssistantMessage('not JSON'), fauxAssistantMessage(JSON.stringify(verdict))]);
    sdk.errors.push(null, new Error('Connection error.'));
    await expect(adapter('json_mode_first').startRun(input)).rejects.toMatchObject({
      details: { modelResponseObserved: true },
    });
    expect(sdk.calls).toEqual(['local', 'local']);
    expect(events).toEqual([]);
  });

  it('does not dispatch when the invocation budget is already exhausted', async () => {
    await expect(adapter('free_form_only').startRun({ ...input, timeoutMs: 0 })).rejects.toMatchObject({ category: 'timeout' });
    expect(sdk.calls).toEqual([]);
    expect(events).toEqual([]);
  });

  it('does not start another route after the in-flight deadline and total budget expire', async () => {
    sdk.errors.push({ delayMs: 250, error: new Error('Connection error.') });
    await expect(adapter('free_form_only').startRun({ ...input, timeoutMs: 200 })).rejects.toMatchObject({ category: 'timeout' });
    expect(sdk.calls).toEqual(['local']);
    expect(events.every(event => event.profileId === 'primary')).toBe(true);
  });

  it.each([
    { message: '401 unauthorized', status: 401, category: 'input_invalid' },
    { message: '403 forbidden', status: 403, category: 'input_invalid' },
    { message: '429 insufficient balance', status: 429, category: 'input_invalid' },
    { message: '409 conflict', status: 409, category: 'execution_failed' },
    { message: 'unknown failure', status: undefined, category: 'execution_failed' },
  ])('preserves the original failure and does not switch profiles: $message', async ({ message, status, category }) => {
    sdk.errors.push(Object.assign(new Error(message), status === undefined ? {} : { status }));
    await expect(adapter('free_form_only').startRun(input)).rejects.toMatchObject({ category });
    expect(sdk.calls).toEqual(['local']);
    expect(events).toEqual([]);
  });
});
