import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  getDefaultPdConfig,
  validatePdConfig,
  type ActivatedPrinciple,
} from '@principles/core/runtime';
import type { HostEvent } from '@principles/core/host';
import {
  createProductionHostRuntime,
  resetConfigSessionSelectionCoordinators,
  resolveSessionSelectionFromConfig,
  scoreCandidatesHierarchically,
  scoreCandidatesWithLocalLlm,
  type ActivePrinciplePromptResult,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePrinciples(count: number): ActivatedPrinciple[] {
  const domains = ['Git', 'Database', 'Security', 'Frontend', 'Testing', 'Release', 'Billing', 'Auth', 'API', 'CLI'];
  return Array.from({ length: count }, (_, i) => {
    const domain = domains[i % domains.length]!;
    const idx = i + 1;
    const padded = String(idx).padStart(4, '0');
    return {
      principleId: `11111111-1111-4111-8111-${String(idx).padStart(12, '0')}`,
      identityKind: 'ledger_uuid',
      title: `${domain} Rule ${idx}`,
      text: `When working on ${domain} task #${idx}, verify invariant ${idx} before applying changes.`,
      applicability: [`[${domain}] Scenario ${idx}`],
      artifactId: `art-${padded}`,
      activationId: `act-${padded}`,
      artifactContentSha256: `sha-${padded}`,
      authority: 'owner',
    };
  });
}

function makeMockLocalLlmFetch(
  scoreFn: (candidateText: string, callIndex: number) => number,
  options?: {
    httpErrorOnCall?: number;
    insufficientOnCall?: number;
    wrapThinkFence?: boolean;
    ollamaNativeShape?: boolean;
    invalidScoreOnCall?: number;
  },
): { fetchImpl: typeof fetch; callCount: () => number } {
  let calls = 0;
  const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
    const idx = calls;
    calls += 1;
    if (options?.httpErrorOnCall === idx) {
      return new Response('server busy', { status: 500 });
    }
    const req = JSON.parse(String(init?.body ?? '{}')) as {
      messages: { role: string; content: string }[];
    };
    const userPayload = JSON.parse(req.messages[1]?.content ?? '{}') as {
      candidates: { ref: string; text: string }[];
    };
    const scores: Record<string, number> = {};
    for (const c of userPayload.candidates) {
      scores[c.ref] = options?.invalidScoreOnCall === idx ? 1.5 : scoreFn(c.text, idx);
    }
    const rawJson = JSON.stringify({
      insufficient_context: options?.insufficientOnCall === idx,
      scores,
    });
    const content = options?.wrapThinkFence
      ? `<think>evaluating candidates</think>\n\`\`\`json\n${rawJson}\n\`\`\``
      : rawJson;
    const body = options?.ollamaNativeShape
      ? { message: { role: 'assistant', content } }
      : { choices: [{ message: { role: 'assistant', content } }] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { fetchImpl, callCount: () => calls };
}

afterEach(() => {
  resetConfigSessionSelectionCoordinators();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle drain */ }
  }
});

describe('scoreCandidatesWithLocalLlm (pure local OpenAI-compatible / Ollama scorer)', () => {
  const LOCAL_MODEL = {
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'qwen2.5:3b',
    apiKeyEnv: '',
  };

  it('scores candidates with <think> + json fences and supports Ollama native response shape', async () => {
    const principles = makePrinciples(6);
    const { fetchImpl } = makeMockLocalLlmFetch(
      (text) => (text.includes('Database task #2') ? 0.94 : 0.12),
      { wrapThinkFence: true, ollamaNativeShape: true },
    );

    const outcome = await scoreCandidatesWithLocalLlm({
      candidates: principles,
      currentInstruction: '检查 Database task #2 的迁移锁',
      model: LOCAL_MODEL,
      fetchImpl,
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.reason).toBe('scored_local_llm');
    expect(outcome.scores.get('act-0002')).toBe(0.94);
    expect(outcome.scores.get('act-0001')).toBe(0.12);
  });

  it.each([
    { request: 120, wave: 500, bodyDelay: 240, code: 'SELECTION_EXPIRED' },
    { request: 500, wave: 120, bodyDelay: 240, code: 'TURN_DEADLINE_EXCEEDED' },
    { request: 500, wave: 500, bodyDelay: 240, code: undefined },
  ])('keeps the shorter deadline through the response body: %o', async ({ request, wave, bodyDelay, code }) => {
    vi.useFakeTimers();
    try {
      const fetchImpl: typeof fetch = async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const timer = setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({
                message: { content: JSON.stringify({ insufficient_context: false, scores: { c1: 0.8 } }) },
              })));
              controller.close();
            }, bodyDelay);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              controller.error(new Error('aborted'));
            }, { once: true });
          },
        });
        return new Response(stream);
      };
      const pending = scoreCandidatesWithLocalLlm({
        candidates: makePrinciples(1), currentInstruction: 'normal fixture',
        model: LOCAL_MODEL, fetchImpl, requestTimeoutMs: request, outerDeadlineAt: Date.now() + wave,
      });
      await vi.advanceTimersByTimeAsync(bodyDelay);
      const outcome = await pending;
      expect(outcome.status).toBe(code ? 'degraded' : 'ok');
      if (code) expect(outcome.failureCodes).toContain(code);
      else expect(outcome.scores.get('act-0001')).toBe(0.8);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { payload: { scores: { c1: 0.9 } }, status: 'degraded' },
    { payload: { insufficient_context: 'true', scores: { c1: 0.9 } }, status: 'degraded' },
    { payload: { insufficient_context: 'false', scores: { c1: 0.9 } }, status: 'degraded' },
    { payload: { insufficient_context: false, scores: { c1: 0.9 } }, status: 'ok' },
    { payload: { insufficient_context: true, scores: {} }, status: 'insufficient_context' },
  ])('requires an explicit boolean insufficient_context: %o', async ({ payload, status }) => {
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(payload) },
    }));
    const outcome = await scoreCandidatesWithLocalLlm({
      candidates: makePrinciples(1), currentInstruction: 'normal fixture',
      model: LOCAL_MODEL, fetchImpl,
    });
    expect(outcome.status).toBe(status);
    if (status === 'degraded') expect(outcome.failureCodes).toContain('SELECTION_OUTPUT_INVALID');
    if (status === 'ok') expect(outcome.scores.get('act-0001')).toBe(0.9);
    else expect(outcome.scores.size).toBe(0);
  });

  it('rejects out-of-range scores and isolates partial HTTP failures honestly (EP-03 / rc-9)', async () => {
    const principles = makePrinciples(14); // 2 batches (12 + 2)
    const invalid = makeMockLocalLlmFetch(() => 0.5, { invalidScoreOnCall: 0 });
    const badRes = await scoreCandidatesWithLocalLlm({
      candidates: principles.slice(0, 4),
      currentInstruction: '检查构建配置',
      model: LOCAL_MODEL,
      fetchImpl: invalid.fetchImpl,
    });
    expect(badRes.status).toBe('degraded');
    expect(badRes.failureCodes).toContain('DECISION_SCORE_INVALID');

    const partial = makeMockLocalLlmFetch(() => 0.8, { httpErrorOnCall: 1 });
    const partialRes = await scoreCandidatesWithLocalLlm({
      candidates: principles,
      currentInstruction: '检查构建配置',
      model: LOCAL_MODEL,
      fetchImpl: partial.fetchImpl,
      maxConcurrency: 1,
    });
    expect(partialRes.status).toBe('partial');
    expect(partialRes.failureCodes).toContain('TRANSPORT_HTTP_ERROR');
    expect(partialRes.scores.size).toBe(12);
  });

  it('powers 500-principle 2-stage hierarchical routing in <= 6 local LLM calls (vs 42 flat)', async () => {
    const corpus500 = makePrinciples(500);
    const { fetchImpl, callCount } = makeMockLocalLlmFetch((text) => {
      if (text.startsWith('Domain "Database')) return 0.91;
      if (text.startsWith('Domain "')) return 0.1;
      if (text.includes('Database task #42,')) return 0.96;
      return 0.1;
    });

    const outcome = await scoreCandidatesHierarchically({
      candidates: corpus500,
      currentInstruction: '检查 Database task #42 数据库迁移约束',
      model: LOCAL_MODEL,
      fetchImpl,
      maxConcurrency: 4,
      scoreFlat: scoreCandidatesWithLocalLlm,
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.routing?.mode).toBe('hierarchical');
    expect(callCount()).toBeLessThanOrEqual(6);
    expect(outcome.scores.get('act-0042')).toBe(0.96);
    expect(outcome.scores.get('act-0001')).toBe(0);
  });
});

describe('sessionSelection .pd/config.yaml validation and production host wiring', () => {
  it('validates sessionSelection config and rejects unknown keys or out-of-range values', () => {
    const base = getDefaultPdConfig();
    const valid = validatePdConfig({
      ...base,
      sessionSelection: {
        enabled: true,
        backend: 'local_llm',
        model: 'qwen2.5:3b',
        relevanceThreshold: 0.72,
        passthroughMaxItems: 15,
        persistentCache: true,
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.sessionSelection?.backend).toBe('local_llm');
      expect(valid.value.sessionSelection?.model).toBe('qwen2.5:3b');
    }

    const unknownKey = validatePdConfig({
      ...base,
      sessionSelection: { enabled: true, ghostKey: 123 },
    });
    expect(unknownKey.ok).toBe(false);

    const badThreshold = validatePdConfig({
      ...base,
      sessionSelection: { enabled: true, relevanceThreshold: 1.5 },
    });
    expect(badThreshold.ok).toBe(false);
  });

  it('resolves opt-in local_llm config automatically in createProductionHostRuntime and stays off when disabled', async () => {
    const workspaceDir = makeTempDir('pd-step3-config-wiring-');
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });

    // Seed 18 activations (> 15 passthrough ceiling).
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    const principles = makePrinciples(18);
    try {
      const db = conn.getDb();
      const store = new SqliteActivationStateStore(conn);
      const insertArtifact = db.prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, 'principle', ?, ?, NULL, '[]', 'validated', ?, ?, ?)
      `);
      for (let i = 0; i < principles.length; i += 1) {
        const p = principles[i]!;
        const at = new Date(Date.UTC(2026, 11, 20, 0, i, 0)).toISOString();
        insertArtifact.run(
          p.artifactId,
          `task-${i + 1}`,
          p.principleId,
          JSON.stringify({
            principleDraft: { title: p.title, statement: p.text, applicability: p.applicability },
          }),
          at,
          at,
        );
        await store.recordActivation({
          activationId: p.activationId,
          idempotencyKey: `${p.artifactId}::prompt`,
          artifactId: p.artifactId,
          channel: 'prompt',
          action: 'prompt_activate',
          targetRef: `ledger://${p.principleId}`,
          activatedAt: at,
          deactivatedAt: null,
        });
      }
    } finally {
      conn.close();
    }

    // 1. Default config has sessionSelection.enabled=true & persistentCache=true,
    //    and activates zero-network `local_symbolic` out of the box when no external model is configured.
    const defaultCfg = getDefaultPdConfig();
    expect(defaultCfg.sessionSelection).toEqual({ enabled: true, persistentCache: true });
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(defaultCfg), 'utf8');
    expect(resolveSessionSelectionFromConfig(workspaceDir, defaultCfg)).toMatchObject({
      backend: 'local_symbolic',
      isImplicitDefault: true,
      relevanceThreshold: 0.14,
      passthroughMaxItems: 15,
      maxDynamicItems: 5,
    });

    // Explicit `enabled: false` disables even when a model is configured.
    expect(resolveSessionSelectionFromConfig(workspaceDir, {
      ...defaultCfg,
      sessionSelection: { enabled: false, model: 'qwen2.5:3b' },
    })).toBeUndefined();

    const makeEvent = (turnId: string, promptContent: string): HostEvent => ({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-cfg-1',
        turnId,
        promptContent,
        modelContext: { contextTokenBudget: 1_000_000, contextWindowSource: 'model' },
      },
    });

    const nativeObserved: ActivePrinciplePromptResult[] = [];
    const nativeRuntime = createProductionHostRuntime({
      hostKind: 'codex',
      async beforePromptBuild(event, prompt) {
        nativeObserved.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    // Large corpus (18 > 15 principles) activates default local_symbolic out of the box.
    await nativeRuntime.dispatch(makeEvent('turn-0', '检查 Database task #2 的迁移锁'));
    expect(nativeObserved[0]?.tieredSelection?.scorerBackend).toBe('local_symbolic');

    const wbObserved: ActivePrinciplePromptResult[] = [];
    const wb = createProductionHostRuntime({
      hostKind: 'workbuddy',
      async beforePromptBuild(event, prompt) {
        wbObserved.push(prompt);
        if (!prompt.additionalContext) return { decision: 'allow', source: event.source };
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await wb.dispatch(makeEvent('wb-1', '给紫色主题起一个新名字'));
    expect(wbObserved[0]?.activationIds).toEqual([]);
    expect(wbObserved[0]?.tieredSelection?.scorerBackend).toBe('local_symbolic');
    await wb.dispatch(makeEvent('wb-2', principles[0]!.text));
    expect(wbObserved[1]?.activationIds).toContain(principles[0]!.activationId);

    // The WorkBuddy hook wires its configured scorer as adaptiveGapProvider,
    // not the older adaptivePriorityProvider option. Local fallback must not preempt it.
    const wbGapProvider = vi.fn(async () => undefined);
    const wbScored = createProductionHostRuntime({
      hostKind: 'workbuddy',
      adaptiveGapProvider: wbGapProvider,
      async beforePromptBuild(event) { return { decision: 'allow', source: event.source }; },
    });
    await wbScored.dispatch(makeEvent('wb-scored', '给紫色主题起一个新名字'));
    expect(wbGapProvider).toHaveBeenCalledTimes(1);

    await wb.dispatch(makeEvent('wb-3', 'verify'));
    expect(wbObserved[2]?.activationIds).toContain(principles[0]!.activationId);

    // 2. Setting ONLY `model` in .pd/config.yaml activates local_llm + persistentCache by default
    //    (no need to specify `enabled: true` or `backend`) — zero code changes in host adapter!
    const enabledCfg = {
      ...defaultCfg,
      sessionSelection: {
        model: 'qwen2.5:3b',
        requestTimeoutMs: 650,
        alwaysOnPrincipleIds: [principles[0]!.principleId],
      },
    };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(enabledCfg), 'utf8');

    const { fetchImpl } = makeMockLocalLlmFetch((text) =>
      text.includes('Database task #2,') ? 0.95 : 0.1,
    );
    vi.stubGlobal('fetch', fetchImpl);

    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      async beforePromptBuild(event, prompt) {
        observed.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });

    const planned = resolveSessionSelectionFromConfig(workspaceDir, enabledCfg);
    expect(planned?.requestTimeoutMs).toBe(650);
    if (!planned) throw new Error('The configured session selector should be enabled.');
    const scheduled = vi.spyOn(planned.coordinator, 'scheduleBackgroundRefresh');
    await runtime.dispatch(makeEvent('turn-1', '检查 Database task #2 的迁移锁'));
    expect(scheduled).toHaveBeenCalledWith(expect.objectContaining({ requestTimeoutMs: 650 }));
    expect(observed[0]?.tieredSelection?.cacheLookup).toBe('cold_start');
    expect(observed[0]?.tieredSelection?.refreshScheduled).toBe(true);

    const resolved = resolveSessionSelectionFromConfig(workspaceDir, enabledCfg);
    expect(resolved).toBeDefined();
    await resolved?.coordinator.flush(workspaceDir, 'sess-cfg-1');

    // Simulate a fresh subprocess (clear in-memory pool, keep SQLite cache on disk!).
    resetConfigSessionSelectionCoordinators();

    await runtime.dispatch(makeEvent('turn-2', '继续'));
    expect(observed[1]?.tieredSelection?.mode).toBe('scored_tiered');
    expect(observed[1]?.tieredSelection?.cacheLookup).toBe('hit_ok');
    expect(observed[1]?.principleIds).toEqual([principles[0]!.principleId, principles[1]!.principleId]);
  });

  it('rejects non-http(s) sessionSelection.endpoint URLs and normalizes OLLAMA_HOST origin', () => {
    const workspaceDir = makeTempDir('pd-step3-endpoint-config-');
    const defaultCfg = getDefaultPdConfig();
    const invalidValidation = validatePdConfig({
      ...defaultCfg,
      sessionSelection: {
        model: 'qwen2.5:3b',
        endpoint: 'file:///etc/passwd',
      },
    });
    expect(invalidValidation.ok).toBe(false);

    const resolvedInvalid = resolveSessionSelectionFromConfig(workspaceDir, {
      ...defaultCfg,
      sessionSelection: {
        model: 'qwen2.5:3b',
        endpoint: 'file:///etc/passwd',
      },
    });
    expect(resolvedInvalid).toBeUndefined();

    const prevOllama = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = 'http://127.0.0.1:11434/custom/path';
    try {
      const resolved = resolveSessionSelectionFromConfig(workspaceDir, {
        ...defaultCfg,
        sessionSelection: {
          model: 'qwen2.5:3b',
        },
      });
      expect(resolved?.model.endpoint).toBe('http://127.0.0.1:11434/v1/chat/completions');
    } finally {
      if (prevOllama === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = prevOllama;
    }
  });

  it('activates default local_symbolic when corpus exceeds 15 principles, tolerates no-op Adaptive providers, and yields when Adaptive claims the turn', async () => {
    const workspaceDir = makeTempDir('pd-scale-default-symbolic-');
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    const defaultCfg = getDefaultPdConfig();
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(defaultCfg), 'utf8');

    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    const store = new SqliteActivationStateStore(conn);
    try {
      const db = conn.getDb();
      for (let i = 1; i <= 16; i += 1) {
        const at = new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 1000).toISOString();
        const isTarget = i === 1 || i >= 12;
        const text = i === 1 ? `Run database migration lock verification before altering schema tables. ${"safety ".repeat(3000)}` : isTarget
          ? 'Run database migration lock verification before altering schema tables.'
          : `Unrelated housekeeping checklist directive number ${i} for generic workspace upkeep.`;
        db.prepare(`
          INSERT INTO pi_artifacts (
            artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
            lineage_artifact_ids, validation_status, content_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          `art-scale-${i}`,
          'principle',
          `task-scale-${i}`,
          `P-SCALE-${i}`,
          null,
          '[]',
          'validated',
          JSON.stringify({
            principleDraft: {
              title: isTarget ? 'Database migration lock check' : `Housekeeping #${i}`,
              statement: text,
              applicability: isTarget ? 'database migration schema lock' : `housekeeping ${i}`,
            },
          }),
          at,
          at,
        );
        await store.recordActivation({
          activationId: `act-scale-${i}`,
          idempotencyKey: `art-scale-${i}::prompt`,
          artifactId: `art-scale-${i}`,
          channel: 'prompt',
          action: 'prompt_activate',
          targetRef: `ledger://P-SCALE-${i}`,
          activatedAt: at,
          deactivatedAt: null,
        });
      }
    } finally {
      conn.close();
    }

    const event: HostEvent = {
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-scale-default-symbolic',
        turnId: 'turn-1',
        promptContent: 'verify database migration schema lock before running alter table',
        modelContext: { contextTokenBudget: 1_000_000, contextWindowSource: 'model' },
      },
    };

    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      async beforePromptBuild(ev, prompt) {
        observed.push(prompt);
        return { decision: 'modify', source: ev.source, additionalContext: prompt.additionalContext };
      },
    });
    await runtime.dispatch(event);
    expect(observed[0]?.tieredSelection?.scorerBackend).toBe('local_symbolic');
    expect(observed[0]?.principleIds).toContain('P-SCALE-16');
    expect(observed[0]?.principleIds).toHaveLength(5);
    expect(observed[0]?.oversizedActivationIds).toContain('act-scale-1');

    // A no-op adaptivePriorityProvider (e.g. OpenClaw with Adaptive OFF) must NOT starve default local_symbolic.
    const noopAdaptiveProvider = vi.fn(async () => undefined);
    const noopAdaptiveObserved: ActivePrinciplePromptResult[] = [];
    const noopAdaptiveRuntime = createProductionHostRuntime({
      hostKind: 'openclaw',
      adaptivePriorityProvider: noopAdaptiveProvider,
      adaptiveGapProvider: vi.fn(async () => undefined),
      async beforePromptBuild(ev, prompt) {
        noopAdaptiveObserved.push(prompt);
        return { decision: 'modify', source: ev.source, additionalContext: prompt.additionalContext };
      },
    });
    await noopAdaptiveRuntime.dispatch(event);
    expect(noopAdaptiveProvider).toHaveBeenCalledTimes(1);
    expect(noopAdaptiveObserved[0]?.tieredSelection?.scorerBackend).toBe('local_symbolic');

    // When adaptivePriorityProvider actually claims the turn, implicit default local_symbolic yields.
    const activeAdaptiveProvider = vi.fn(async () => ({
      artifactId: 'art-scale-16',
      activationId: 'act-scale-16',
    }));
    const activeAdaptiveObserved: ActivePrinciplePromptResult[] = [];
    const activeAdaptiveRuntime = createProductionHostRuntime({
      hostKind: 'codex',
      adaptivePriorityProvider: activeAdaptiveProvider,
      async beforePromptBuild(ev, prompt) {
        activeAdaptiveObserved.push(prompt);
        return { decision: 'modify', source: ev.source, additionalContext: prompt.additionalContext };
      },
    });
    await activeAdaptiveRuntime.dispatch(event);
    expect(activeAdaptiveProvider).toHaveBeenCalledTimes(1);
    expect(activeAdaptiveObserved[0]?.tieredSelection).toBeUndefined();
  });
});
