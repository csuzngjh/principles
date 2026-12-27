/**
 * PRI-714 (review fix #3): production language wiring proof for the SHARED
 * internalization consumer cycle.
 *
 * The PR's original fault class was "the parameter exists but is not wired" —
 * builder-only tests still pass after deleting the production pass-through.
 * This regression drives the REAL `runInternalizationConsumerCycle` (the one
 * shared executor used by OpenClaw's auto-consumer and the Codex worker)
 * against real workspaces with real `.pd/config.yaml`, and asserts the
 * LANGUAGE DIRECTIVE on the ACTUAL message handed to
 * `adapter.startRun` — the LLM boundary itself:
 *
 *   - explicit `principles.outputLanguage: 'en'` in the workspace config
 *     overrides the zh-CN default (English directive on the wire);
 *   - a config without `principles.outputLanguage` resolves the zh-CN
 *     default (Simplified-Chinese directive on the wire).
 *
 * Only the LLM boundary is doubled (PiAiRuntimeAdapter prototype), and the
 * double returns a valid DreamerOutput so the full dreamer stage (validator,
 * artifact persistence) runs through real production components.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRuntimeStateHandle,
  createPITaskDiagnosticJson,
  getDefaultPdConfig,
  L2AgentLoopAdapter,
  type StartRunInput,
} from '@principles/core/runtime';
import { runInternalizationConsumerCycle } from '../src/internalization-consumer-cycle.js';

const dirs: string[] = [];

function makeWorkspace(outputLanguage?: 'en'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cycle-lang-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig() as Record<string, unknown> & {
    features: Record<string, { enabled: boolean }>;
    internalAgents: { defaultRuntime: string; agents: Record<string, { enabled: boolean; runtimeProfile?: string }> };
    runtimeProfiles: Record<string, unknown>;
    principles?: { outputLanguage?: string };
  };
  config.features.internalization_full_chain.enabled = true;
  config.internalAgents.agents.dreamer.enabled = true;
  config.internalAgents.agents.diagnostician.enabled = true;
  config.runtimeProfiles['pi-ai.llamacpp'] = {
    type: 'pi-ai',
    provider: 'llamacpp',
    model: 'qwen3.8-27b-llamacpp',
    apiKeyEnv: 'LLAMACPP_API_KEY',
    baseUrl: 'http://127.0.0.1:8080/v1',
    timeoutMs: 300_000,
  };
  config.internalAgents.defaultRuntime = 'pi-ai.llamacpp';
  config.internalAgents.agents.diagnostician.runtimeProfile = 'pi-ai.llamacpp';
  // PRI-719: the consumer resolves the LEASED stage's own binding — declare
  // the dreamer's profile explicitly (the shipped default otherwise pins
  // every agent to openclaw.default).
  config.internalAgents.agents.dreamer.runtimeProfile = 'pi-ai.llamacpp';
  // Workspace-level language: present in A, absent in B (default zh-CN).
  if (outputLanguage !== undefined) {
    config.principles = { outputLanguage };
  }
  // JSON is valid YAML — same trick the shared executor tests use.
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  return root;
}

/** Seed a pending dreamer task through the REAL state manager. */
async function seedDreamerTask(workspaceDir: string): Promise<string> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
  try {
    const { stateManager } = handle;
    await stateManager.createTask({
      taskId: 'dreamer-lang-001',
      taskKind: 'dreamer',
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({
        dependencyTaskIds: [],
        channel: 'prompt',
        timeoutMs: 300_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    });
    return 'dreamer-lang-001';
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * LLM-boundary double: record every startRun inputPayload (the actual prompt
 * message) and its systemPrompt (PRI-633: the role/protocol instruction +
 * language directive travel on the system channel), then satisfy the dreamer
 * stage with a model-facing Dreamer candidates so the real runner + validator + artifact
 * store complete the run.
 */
function spyDreamerBoundary(): { messages: string[]; systemPrompts: string[] } {
  const messages: string[] = [];
  const systemPrompts: string[] = [];
  const caps = {
    supportsStructuredJsonOutput: false,
    supportsToolUse: true,
    supportsWorkingDirectory: false,
    supportsModelSelection: false,
    supportsLongRunningSessions: false,
    supportsCancellation: false,
    supportsArtifactWriteBack: false,
    supportsConcurrentRuns: false,
    supportsStreaming: false,
  };
  vi.spyOn(L2AgentLoopAdapter.prototype, 'startRun').mockImplementation(async function (this: unknown, input: StartRunInput) {
    messages.push(typeof input.inputPayload === 'string' ? input.inputPayload : JSON.stringify(input.inputPayload));
    systemPrompts.push(String(input.systemPrompt));
    return { runId: `run-${input.taskRef.taskId}`, runtimeKind: 'pi-ai-l2', startedAt: new Date().toISOString() };
  });
  vi.spyOn(L2AgentLoopAdapter.prototype, 'pollRun').mockImplementation(async (runId: string) => ({
    status: 'succeeded' as const, runId,
  }));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'fetchOutput').mockImplementation(async (runId: string) => {
    return {
      runId,
      payload: {
        candidates: [{
          candidateIndex: 0,
          badDecision: 'recorded bad decision',
          betterDecision: 'recorded better decision',
          rationale: 'recorded rationale',
          confidence: 0.9,
          riskLevel: 'low' as const,
          strategicPerspective: 'safety',
        }],
        contextRefs: [],
      },
    };
  });
  vi.spyOn(L2AgentLoopAdapter.prototype, 'cancelRun').mockImplementation(async () => undefined);
  vi.spyOn(L2AgentLoopAdapter.prototype, 'getCapabilities').mockImplementation(async () => caps);
  vi.spyOn(L2AgentLoopAdapter.prototype, 'healthCheck').mockImplementation(async () => ({
    healthy: true, degraded: false, warnings: [], lastCheckedAt: new Date().toISOString(),
  }));
  return { messages, systemPrompts };
}

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeEach(() => {
  vi.restoreAllMocks();
  process.env.LLAMACPP_API_KEY = 'test-key';
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.LLAMACPP_API_KEY;
  const { disposePainSignalBridgesForWorkspace } = await import('@principles/core/runtime');
  for (const dir of dirs) {
    await disposePainSignalBridgesForWorkspace(dir).catch(() => undefined);
  }
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const dir of dirs.splice(0)) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await sleep(150);
      }
    }
    if (lastError !== null) throw new Error(`cleanup failed on ${dir}: ${String(lastError).slice(0, 120)}`);
  }
});

describe('runInternalizationConsumerCycle — outputLanguage reaches adapter.startRun (PRI-714 review fix)', () => {
  it('explicit principles.outputLanguage=en overrides the zh-CN default on the startRun message', async () => {
    const workspace = makeWorkspace('en');
    await seedDreamerTask(workspace);
    const { messages, systemPrompts } = spyDreamerBoundary();

    const outcome = await runInternalizationConsumerCycle(workspace, {
      owner: 'test', logLabel: 'Test', logger, emitEvent: () => undefined,
    });

    expect(outcome.ran).toBe(true);
    expect(outcome.taskKind).toBe('dreamer');
    const handle = await createRuntimeStateHandle({workspaceDir:workspace, readonly:true});
    try {
      const artifacts = await handle.stateManager.piArtifactStore.listBySourceTaskId('dreamer-lang-001');
      expect(artifacts).toHaveLength(1);
      expect(JSON.parse(artifacts[0]?.contentJson ?? '{}')).toMatchObject({valid:true,taskId:'dreamer-lang-001',generatedAt:expect.any(String),contextRefs:[]});
    } finally {
      await handle.close();
    }
    expect(messages).toHaveLength(1);
    const message = messages[0] ?? '';
    const systemPrompt = systemPrompts[0] ?? '';
    expect(systemPrompt).toContain('LANGUAGE DIRECTIVE');
    expect(systemPrompt).toContain('MODEL OUTPUT CONTRACT (V2.2) — omit valid, taskId, generatedAt and sourcePainId (runner-owned):');
    expect(systemPrompt).toContain('English');
    expect(systemPrompt).toContain('(candidates[].badDecision, candidates[].betterDecision, candidates[].rationale, candidates[].strategicPerspective)');
    expect(systemPrompt).not.toContain('Simplified Chinese');
    // PRI-633: the directive does not ride in the payload.
    expect(message).not.toContain('LANGUAGE DIRECTIVE');
  }, 60_000);

  it('a config without principles.outputLanguage resolves the zh-CN default on the startRun message', async () => {
    const workspace = makeWorkspace();
    await seedDreamerTask(workspace);
    const { messages, systemPrompts } = spyDreamerBoundary();

    const outcome = await runInternalizationConsumerCycle(workspace, {
      owner: 'test', logLabel: 'Test', logger, emitEvent: () => undefined,
    });

    expect(outcome.ran).toBe(true);
    expect(outcome.taskKind).toBe('dreamer');
    const handle = await createRuntimeStateHandle({workspaceDir:workspace, readonly:true});
    try {
      const artifacts = await handle.stateManager.piArtifactStore.listBySourceTaskId('dreamer-lang-001');
      expect(artifacts).toHaveLength(1);
      expect(JSON.parse(artifacts[0]?.contentJson ?? '{}')).toMatchObject({valid:true,taskId:'dreamer-lang-001',generatedAt:expect.any(String),contextRefs:[]});
    } finally {
      await handle.close();
    }
    expect(messages).toHaveLength(1);
    const systemPrompt = systemPrompts[0] ?? '';
    expect(systemPrompt).toContain('LANGUAGE DIRECTIVE');
    expect(systemPrompt).toContain('MODEL OUTPUT CONTRACT (V2.2) — omit valid, taskId, generatedAt and sourcePainId (runner-owned):');
    expect(systemPrompt).toContain('Simplified Chinese');
    expect(systemPrompt).toContain('简体中文');
  }, 60_000);
});
