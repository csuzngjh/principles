import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const catalog = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@earendil-works/pi-ai/compat', async importActual => {
  const actual = await importActual<typeof import('@earendil-works/pi-ai/compat')>();
  return { ...actual, getModel: (provider: string, model: string) =>
    provider === 'faux' ? catalog.get(model) : actual.getModel(provider as never, model as never),
    getProviders: () => ['faux', ...actual.getProviders()] };
});
import { registerFauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/compat';
import { L2AgentLoopAdapter } from '../../adapter/l2-agent-loop-adapter.js';
import { PiAiRuntimeAdapter } from '../../adapter/pi-ai-runtime-adapter.js';
import { profileAvailabilityFailure, runConfiguredProfileFailover, transportAvailability, type ProfileFailoverEvent } from '../../adapter/profile-failover.js';
import { BasePeerRunner } from '../base-peer-runner.js';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { PDRuntimeError, type PDErrorCategory } from '../../error-categories.js';
import type { TaskRecord } from '../../task-status.js';
import type { PeerRunnerDeps, PeerRunnerOptions, PeerRunnerResult } from '../peer-runner-types.js';

const primary = { runtimeProfileId: 'local', provider: 'faux', model: 'local', apiKeyEnv: 'PD_FAILOVER_LOCAL_TEST' };
const backup = { runtimeProfileId: 'backup', provider: 'faux', model: 'backup', apiKeyEnv: 'PD_FAILOVER_BACKUP_TEST' };
const input = { agentSpec: { agentId: 'dreamer', schemaVersion: 'v1' }, inputPayload: 'synthetic', contextItems: [], timeoutMs: 5000 };
interface TestOutput { data: string }
class Runner extends BasePeerRunner<{contextHash: string}, TestOutput> {
  constructor(deps: PeerRunnerDeps, options: PeerRunnerOptions) {
    super(deps, options, { runnerName: 'test', expectedTaskKind: 'dreamer', defaultAgentId: 'test', resultRefPrefix: 'test' });
  }
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> { return new Set(['input_invalid', 'output_invalid']); }
  async buildContext() { return { contextHash: 'synthetic' }; }
  async invokeRuntime() { return this.runtimeAdapter.startRun(input); }
  async validateOutput(output: unknown) {
    return { valid: typeof output === 'object' && output !== null && Reflect.get(output, 'data') === 'ok', errors: [] };
  }
  async succeedTask(taskId: string, runId: string, output: TestOutput, _task: TaskRecord): Promise<PeerRunnerResult<TestOutput>> {
    const now = new Date().toISOString();
    await this.stateManager.commitPIArtifactAndFinalize({
      fence: this.requireLeaseFence(), runId, resultRef: `test://${runId}`, outputPayload: JSON.stringify(output),
      artifact: { artifactId: `art-${taskId}`, artifactKind: 'principle', sourceTaskId: taskId, lineageArtifactIds: [], validationStatus: 'pending', contentJson: JSON.stringify(output), createdAt: now, updatedAt: now },
    });
    const committed = await this.stateManager.getTask(taskId);
    return { status: 'succeeded', taskId, runId, output, attemptCount: committed?.attemptCount ?? 0 };
  }
}

describe('configured runtime failover uses one runner lease and one durable output', () => {
  let registration: ReturnType<typeof registerFauxProvider>;
  let manager: RuntimeStateManager;
  let root: string;
  let events: ProfileFailoverEvent[];
  const unavailable = () => ({ ...fauxAssistantMessage(''), content: [], stopReason: 'error' as const, errorMessage: 'Connection error.' });
  function adapter() {
    return new PiAiRuntimeAdapter({ ...primary, fallbackProfiles: [backup], maxRetries: 0, outputPathStrategy: 'free_form_only', onProfileFailover: event => events.push(event) });
  }
  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'pd-profile-failover-'));
    vi.stubEnv('PD_EXPERIMENT_ROOT', root);
    vi.stubEnv(primary.apiKeyEnv, 'synthetic-primary');
    vi.stubEnv(backup.apiKeyEnv, 'synthetic-backup');
    registration = registerFauxProvider({ models: [{ id: 'local' }, { id: 'backup' }] });
    catalog.set('local', registration.getModel('local'));
    catalog.set('backup', registration.getModel('backup'));
    manager = new RuntimeStateManager({ workspaceDir: root });
    await manager.initialize();
    events = [];
  });
  afterEach(async () => {
    await manager.close();
    registration.unregister();
    catalog.clear();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  it('falls back on a local connection error, commits exactly one artifact/run, and prefers the recovered primary on next task', async () => {
    registration.setResponses([unavailable(), fauxAssistantMessage('{"data":"ok"}'), fauxAssistantMessage('{"data":"ok"}')]);
    const runtimeAdapter = adapter();
    const runner = new Runner({ stateManager: manager, runtimeAdapter, eventEmitter: new StoreEventEmitter(), artifactStore: manager.piArtifactStore }, { owner: 'test', runtimeKind: 'pi-ai', timeoutMs: 5000, pollIntervalMs: 1 });
    for (const taskId of ['first', 'second']) {
      await manager.createTask({ taskId, taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3 });
      const result = await runner.run(taskId);
      expect(result.status).toBe('succeeded');
      expect(await manager.getRunsByTask(taskId)).toHaveLength(1);
      expect(await manager.piArtifactStore.listBySourceTaskId(taskId)).toHaveLength(1);
      expect((await manager.getTask(taskId))?.attemptCount).toBe(1);
    }
    expect(events.map(e => [e.profileId, e.status])).toEqual([['local','unavailable'],['backup','selected'],['local','selected']]);
    expect(registration.state.callCount).toBe(3);
  });
  it('returns the structured network availability reason when both authorized signal-classifier profiles fail before output', async () => {
    // The actual Pi adapter, JSON-mode structured ladder and profile failover
    // execute with deterministic error AssistantMessages, rather than depending
    // on which SDK exception shape a destroyed TCP socket happens to produce.
    registration.setResponses([unavailable(), unavailable()]);
    const runtimeAdapter = new PiAiRuntimeAdapter({
      ...primary, fallbackProfiles: [backup], maxRetries: 0,
      outputPathStrategy: 'json_mode_first', maxRepairAttempts: 1,
      onProfileFailover: event => events.push(event),
    });
    await expect(runtimeAdapter.startRun({
      ...input,
      agentSpec: { agentId: 'signal-collector', schemaVersion: 'v1' },
      outputSchemaRef: 'signal-classification-output',
    })).rejects.toMatchObject({
      category: 'execution_failed',
      details: { profileAvailabilityFailure: 'network_unavailable' },
    });
    expect(registration.state.callCount).toBe(2);
    expect(events.map(event => [event.profileId, event.status, event.reason])).toEqual([
      ['local', 'unavailable', 'network_unavailable'],
      ['backup', 'unavailable', 'network_unavailable'],
    ]);
  });
  it('does not switch models for a semantic/schema output failure', async () => {
    registration.setResponses([fauxAssistantMessage('not JSON'), fauxAssistantMessage('{"data":"ok"}')]);
    await expect(adapter().startRun(input)).rejects.toMatchObject({ category: 'output_invalid' });
    expect(registration.state.callCount).toBe(1);
    expect(events).toEqual([]);
  });
  it('falls back if the configured local model credential is unavailable, without using the primary key on backup', async () => {
    vi.stubEnv(primary.apiKeyEnv, undefined);
    registration.setResponses([fauxAssistantMessage('{"data":"ok"}')]);
    const runtimeAdapter = adapter();
    const handle = await runtimeAdapter.startRun(input);
    expect((await runtimeAdapter.fetchOutput(handle.runId))?.payload).toEqual({ data: 'ok' });
    expect(events.map(e => [e.profileId, e.status])).toEqual([['local','unavailable'],['backup','selected']]);
    expect(registration.state.callCount).toBe(1);
  });
  it('keeps single-wire request budget but allows a route whose primary made no request', async () => {
    registration.setResponses([unavailable(), fauxAssistantMessage('{"data":"ok"}')]);
    const make = () => new PiAiRuntimeAdapter({ ...primary, fallbackProfiles: [backup], singleRequest: true, onProfileFailover: event => events.push(event) });
    await expect(make().startRun(input)).rejects.toMatchObject({ details: expect.objectContaining({ singleRequestBudgetExhausted: true }) });
    expect(registration.state.callCount).toBe(1);
    vi.stubEnv(primary.apiKeyEnv, undefined);
    const next = make();
    const handle = await next.startRun(input);
    expect((await next.fetchOutput(handle.runId))?.payload).toEqual({ data: 'ok' });
    expect(registration.state.callCount).toBe(2);
  });
  it('real L2 dreamer loop switches only after unavailable first turn, retaining same handle output', async () => {
    registration.setResponses([unavailable(), fauxAssistantMessage('{"data":"ok"}')]);
    const runtimeAdapter = new L2AgentLoopAdapter({ ...primary, fallbackProfiles: [backup], totalBudgetMs: 5000, maxEmptyRetries: 0, onProfileFailover: event => events.push(event) }, {
      artifactReader: { getArtifactById: async () => null, listBySourceTaskId: async () => [] },
      principleReader: { listActivePrinciples: async () => [] },
    });
    const handle = await runtimeAdapter.startRun(input);
    expect((await runtimeAdapter.fetchOutput(handle.runId))?.payload).toEqual({ data: 'ok' });
    expect(registration.state.callCount).toBe(2);
    expect(events.map(e => [e.profileId, e.status])).toEqual([['local','unavailable'],['backup','selected']]);
  });
  it('explicit provider content filtering is terminal before structured ladder or backup retry', async () => {
    registration.setResponses([{ ...unavailable(), errorMessage: 'Provider finish_reason: content_filter' }, unavailable(), fauxAssistantMessage('{"data":"ok"}')]);
    const runtimeAdapter = new PiAiRuntimeAdapter({ ...primary, fallbackProfiles: [backup], maxRetries: 0, outputPathStrategy: 'tool_call_first', onProfileFailover: event => events.push(event) });
    const failure = await runtimeAdapter.startRun({ ...input, outputSchemaRef: 'diag-rootcause-output' }).catch((error: unknown) => error);
    expect(registration.state.callCount).toBe(1);
    expect(events).toEqual([]);
    expect(failure).toMatchObject({ category: 'output_invalid' });
  });
  it('does not re-ask L2 or its one-shot path after explicit content filtering', async () => {
    registration.setResponses([{ ...unavailable(), errorMessage: 'Provider finish_reason: content_filter' }, unavailable(), fauxAssistantMessage('{"data":"ok"}')]);
    const runtimeAdapter = new L2AgentLoopAdapter({ ...primary, fallbackProfiles: [backup], totalBudgetMs: 5000, maxEmptyRetries: 0, onProfileFailover: event => events.push(event) }, {
      artifactReader: { getArtifactById: async () => null, listBySourceTaskId: async () => [] },
      principleReader: { listActivePrinciples: async () => [] },
    });
    await expect(runtimeAdapter.startRun(input)).rejects.toMatchObject({ category: 'output_invalid', details: { providerContentFiltered: true } });
    expect(registration.state.callCount).toBe(1);
    expect(events).toEqual([]);
  });
  it('does not switch L2 routes on explicit provider billing rejection', async () => {
    registration.setResponses([{ ...unavailable(), errorMessage: '429 You exceeded your current quota, please check your plan and billing details.' }, fauxAssistantMessage('{"data":"ok"}')]);
    const runtimeAdapter = new L2AgentLoopAdapter({ ...primary, fallbackProfiles: [backup], totalBudgetMs: 5000, maxEmptyRetries: 0, onProfileFailover: event => events.push(event) }, {
      artifactReader: { getArtifactById: async () => null, listBySourceTaskId: async () => [] },
      principleReader: { listActivePrinciples: async () => [] },
    });
    await expect(runtimeAdapter.startRun(input)).rejects.toMatchObject({ category: 'input_invalid', details: { providerErrorClass: 'provider_quota' } });
    expect(registration.state.callCount).toBe(1);
    expect(events).toEqual([]);
  });
  it('tries no more than the ordered authorized route and shares the original deadline', async () => {
    const route = [backup, { ...backup, runtimeProfileId: 'backup2' }, { ...backup, runtimeProfileId: 'backup3' }];
    const attempts: {id: string; budget: number}[] = [];
    await expect(runConfiguredProfileFailover({ input, primary, backups: route, timeoutMs: 5000, invoke: async (profile, budget) => {
      attempts.push({ id: profile?.runtimeProfileId ?? primary.runtimeProfileId, budget });
      throw new PDRuntimeError('execution_failed', 'unavailable', { httpStatus: 503 });
    } })).rejects.toMatchObject({ category: 'execution_failed' });
    expect(attempts.map(attempt => attempt.id)).toEqual(['local', 'backup', 'backup2', 'backup3']);
    expect(attempts.every(attempt => attempt.budget > 0 && attempt.budget <= 5000)).toBe(true);
    expect(transportAvailability('404 model not found')).toBe('endpoint_unavailable');
    expect(transportAvailability('429 too many requests')).toBe('rate_limit');
    expect(transportAvailability('429 insufficient balance')).toBeUndefined();
    expect(transportAvailability('401 forbidden')).toBeUndefined();
  });
  it('rejects semantic refusal and billing errors as model availability evidence', () => {
    expect(profileAvailabilityFailure(new PDRuntimeError('output_invalid', 'No JSON'))).toBeUndefined();
    expect(profileAvailabilityFailure(new PDRuntimeError('execution_failed', 'denied', { httpStatus: 403 }))).toBeUndefined();
    expect(profileAvailabilityFailure(new PDRuntimeError('rate_limit', 'quota', { httpStatus: 429, providerErrorClass: 'provider_quota' }))).toBeUndefined();
    expect(profileAvailabilityFailure(new PDRuntimeError('timeout', 'after output', { modelResponseObserved: true }))).toBeUndefined();
  });
});
