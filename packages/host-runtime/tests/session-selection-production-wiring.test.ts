import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  getDefaultPdConfig,
  resolvePromptBudget,
} from '@principles/core/runtime';
import type { HostEvent, HostEventEmitter } from '@principles/core/host';
import {
  ADAPTIVE_DECISION_INSUFFICIENT_QUESTION,
  candidateQuestionId,
} from '../src/adaptive-decision-protocol.js';
import {
  SessionPrincipleSelectionCoordinator,
  buildActivePrinciplePromptContext,
  createProductionHostRuntime,
  createAdaptivePriorityProvider,
  packSharedDirectives,
  readPromptActivationCandidates,
  resetLexicalContinuationTracker,
  type ActivePrinciplePromptResult,
  type AdaptiveSelectionModel,
} from '../src/index.js';

import { resolveSessionSelectionFromConfig } from '../src/session-selection-config.js';

const TEST_API_KEY_ENV = 'PD_TEST_PHASE3_DECISIONS_KEY';
const TEST_MODEL: AdaptiveSelectionModel = {
  endpoint: 'https://openrouter.ai/api/alpha/decisions',
  model: 'respan/span-02',
  apiKeyEnv: TEST_API_KEY_ENV,
  provider: 'Respan',
};

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-phase3-wiring-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  return dir;
}

interface ActivationSeed {
  /** Stored as the artifact's `principleDraft.statement`. */
  readonly statement: string;
  /**
   * FIXTURE SHORTCUT — not evidence of the approval path: inserts an already-approved row so
   * the activation carries Owner authority, a prerequisite of the adaptive target flows below.
   */
  readonly approved?: boolean;
}

function defaultStatement(index: number): string {
  return `Directive #${index}: always verify concrete invariant ${index} before proceeding with workspace mutations.`;
}

/** Seeds `seeds[i]` as principle #i+1; ids are position-derived so two workspaces seeded alike render alike. */
async function seedActivationSet(workspaceDir: string, seeds: readonly ActivationSeed[]): Promise<string[]> {
  const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  const ids: string[] = [];
  try {
    const db = conn.getDb();
    const store = new SqliteActivationStateStore(conn);
    const insertArtifact = db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'principle', ?, ?, NULL, '[]', 'validated', ?, ?, ?)
    `);
    const insertApproval = db.prepare(`
      INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
      VALUES (?, ?, 'prompt', 'low', 'approved', 1, ?, ?, ?)
    `);
    for (let i = 0; i < seeds.length; i += 1) {
      const seed = seeds[i]!;
      const hex = String(i + 1).padStart(12, '0');
      const pid = `11111111-1111-4111-8111-${hex}`;
      ids.push(pid);
      const artId = `art-${i + 1}`;
      const actId = `act-${i + 1}`;
      const at = new Date(Date.UTC(2026, 11, 17, 0, i, 0)).toISOString();
      insertArtifact.run(
        artId,
        `task-${i + 1}`,
        pid,
        JSON.stringify({
          principleDraft: {
            title: `Rule ${i + 1}`,
            statement: seed.statement,
            applicability: [`Trigger scenario ${i + 1}`],
          },
        }),
        at,
        at,
      );
      await store.recordActivation({
        activationId: actId,
        idempotencyKey: `${artId}::prompt`,
        artifactId: artId,
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: `ledger://${pid}`,
        activatedAt: at,
        deactivatedAt: null,
      });
      if (seed.approved) insertApproval.run(`approval-${artId}`, artId, at, at, 'owner-1');
    }
  } finally {
    conn.close();
  }
  return ids;
}

function seedActivations(workspaceDir: string, count: number): Promise<string[]> {
  return seedActivationSet(
    workspaceDir,
    Array.from({ length: count }, (_, i) => ({ statement: defaultStatement(i + 1) })),
  );
}

beforeEach(() => {
  process.env[TEST_API_KEY_ENV] = 'phase3-test-key';
});

afterEach(() => {
  delete process.env[TEST_API_KEY_ENV];
  resetLexicalContinuationTracker();
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle drain */ }
  }
});

describe('createProductionHostRuntime session-level async Decisions wiring (Phase 3)', () => {
  it.each(['openclaw', 'codex', 'workbuddy'] as const)('does not run a second gap selector when %s uses an explicit session scorer', async (hostKind) => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, Array.from({length: 8}, (_, i) => ({statement: defaultStatement(i), approved: true})));
    const config = getDefaultPdConfig();
    const flag = `host.${hostKind}.adaptive_activation` as const;
    config.features[flag] = { enabled: true, category: 'quiet', source: 'owner' };
    config.adaptiveActivation = { ...TEST_MODEL, replaceableActivationIds: ['act-2', 'act-3', 'act-4', 'act-5', 'act-6'] };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(config));
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      return Response.json({ model: TEST_MODEL.model, provider: TEST_MODEL.provider,
        answers: Object.fromEntries(Object.keys(body.questions).map(key => [key,
          { type: 'noul', noul: key === ADAPTIVE_DECISION_INSUFFICIENT_QUESTION ? 0.05 : 0.95 }])) });
    });
    const gapFetch = vi.fn<typeof fetch>(async () => new Response('', {status: 503}));
    const gap = vi.fn(createAdaptivePriorityProvider({ workspaceDir, model: TEST_MODEL, fetchImpl: gapFetch }));
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind, adaptiveGapProvider: gap,
      sessionSelection: { coordinator, model: TEST_MODEL, alwaysOnPrincipleIds: new Set([pids[0]!]), fetchImpl },
      beforePromptBuild(event, prompt) {
        observed.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await runtime.dispatch({ kind: 'before_prompt_build', source: `${hostKind}:test`, rawPayload: {},
      context: { workspaceDir, sessionId: 'sess-exclusive', turnId: 'turn-1', promptContent: 'verify the release invariants',
        modelContext: { contextTokenBudget: 40_000, contextWindowSource: 'model' } },
    });
    await coordinator.flush(workspaceDir, 'sess-exclusive');
    expect(observed[0]?.tieredSelection?.refreshScheduled).toBe(true);
    expect(observed[0]?.principleIds).toContain(pids[0]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(gapFetch).not.toHaveBeenCalled();
    expect(gap).not.toHaveBeenCalled();
  });

  it('does not start a scoring wave when an existing operator priority owns the turn', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, Array.from({length: 8}, (_, i) => ({statement: defaultStatement(i), approved: true})));
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', {status: 503}));
    const gap = vi.fn(async () => undefined);
    const observed: ActivePrinciplePromptResult[] = [];
    const priority = { artifactId: 'art-2', activationId: 'act-2' };
    const runtime = createProductionHostRuntime({ hostKind: 'openclaw', adaptivePriorityProvider: async () => priority, adaptiveGapProvider: gap,
      sessionSelection: { coordinator, model: TEST_MODEL, alwaysOnPrincipleIds: new Set([pids[0]!]), fetchImpl },
      beforePromptBuild(event, prompt) { observed.push(prompt); return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext }; },
    });
    await runtime.dispatch({ kind: 'before_prompt_build', source: 'openclaw:test', rawPayload: {},
      context: { workspaceDir, sessionId: 'sess-operator-priority', turnId: 'turn-1', promptContent: 'verify the release invariants',
        modelContext: { contextTokenBudget: 40_000, contextWindowSource: 'model' } },
    });
    await coordinator.flush(workspaceDir, 'sess-operator-priority');
    expect(observed[0]?.tieredSelection).toMatchObject({refreshScheduled: false, refreshReason: 'adaptive_priority_claimed'});
    expect(observed[0]?.adaptivePacking?.status).toBe('target_present');
    expect(observed[0]?.principleIds).toContain(pids[0]);
    expect(observed[0]?.activationIds).toContain(priority.activationId);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(gap).not.toHaveBeenCalled();
  });

  it.each([3, 18])('applies shared relevance admission to a corpus of %i directives', async (count) => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, Array.from({length: count}, (_, i) => ({
      statement: i === 0 ? 'migration database rollback schema 数据库迁移回滚' : 'typography spacing font alignment',
      approved: true,
    })));
    for (const hostKind of ['openclaw', 'codex', 'workbuddy'] as const) {
      const observed: ActivePrinciplePromptResult[] = [];
      const runtime = createProductionHostRuntime({ hostKind,
        beforePromptBuild(event, prompt) { observed.push(prompt); return prompt.additionalContext
          ? { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext }
          : { decision: 'allow', source: event.source }; },
      });
      const dispatch = (turnId: string, promptContent?: string) => runtime.dispatch({
        kind: 'before_prompt_build', source: `${hostKind}:test`, rawPayload: {},
        context: { workspaceDir, sessionId: `sess-${hostKind}`, turnId,
          ...(promptContent !== undefined ? {promptContent} : {}),
          modelContext: { contextTokenBudget: 1_000_000, contextWindowSource: 'model' } },
      });
      if (count === 3) {
        await dispatch('turn-0', 'verify');
        expect(observed.pop()?.principleIds).toEqual(pids);
      }
      await dispatch('turn-1', '给紫色主题起一个新名字');
      expect(observed[0]?.principleIds).toEqual([]);
      await dispatch('turn-2', '数据库迁移回滚');
      expect(observed[1]?.principleIds).toEqual([pids[0]]);
      await dispatch('turn-3', '继续');
      expect(observed[2]?.principleIds).toEqual([pids[0]]);
      expect(observed[2]?.tieredSelection?.inheritedContinuation).toBe(true);
      await dispatch('turn-4');
      expect(observed[3]?.principleIds).toEqual(pids);
    }
  });

  it('retains a protected principle while filtering unrelated dynamic items for every host', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivations(workspaceDir, 3);
    const config = getDefaultPdConfig();
    config.sessionSelection = { enabled: true, backend: 'local_symbolic', alwaysOnPrincipleIds: [pids[0]!] };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(config));
    const observed: ActivePrinciplePromptResult[] = [];
    for (const hostKind of ['openclaw', 'codex', 'workbuddy'] as const) {
      await createProductionHostRuntime({hostKind, beforePromptBuild: captureInto(observed)})
        .dispatch(promptEvent(workspaceDir, `sess-protected-${hostKind}`, '给紫色主题起一个新名字'));
    }
    expect(observed.map(prompt => prompt.principleIds)).toEqual([[pids[0]], [pids[0]], [pids[0]]]);
  });

  it.each(['decisions', 'local_llm'] as const)('reports configured %s in the actual shared selection receipt', async (backend) => {
    const workspaceDir = makeTempWorkspace();
    await seedActivations(workspaceDir, 18);
    const config = getDefaultPdConfig();
    config.sessionSelection = { enabled: true, backend, model: TEST_MODEL.model,
      endpoint: backend === 'decisions' ? TEST_MODEL.endpoint : 'http://127.0.0.1:1/v1/chat/completions',
      apiKeyEnv: TEST_MODEL.apiKeyEnv };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(config));
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', {status: 503}));
    vi.stubGlobal('fetch', fetchImpl);
    const observed: ActivePrinciplePromptResult[] = [];
    for (const hostKind of ['openclaw','codex','workbuddy'] as const) {
      await createProductionHostRuntime({hostKind,
        beforePromptBuild(event, prompt) { observed.push(prompt); return {decision: 'modify', source: event.source, additionalContext: prompt.additionalContext}; },
      }).dispatch({kind: 'before_prompt_build', source: `${hostKind}:test`, rawPayload: {},
        context: {workspaceDir, sessionId: `sess-${hostKind}`, turnId: 'turn-1', promptContent: 'verify migration',
          modelContext: {contextTokenBudget: 1_000_000, contextWindowSource: 'model'}},
      });
      const resolved = resolveSessionSelectionFromConfig(workspaceDir, config);
      await resolved?.coordinator?.flush(workspaceDir, `sess-${hostKind}`);
    }
    expect(observed.map(prompt => prompt.tieredSelection?.scorerBackend)).toEqual([backend, backend, backend]);
    vi.unstubAllGlobals();
  });

  it('uses the same implicit-default arbitration for a ready deferred gap as for a synchronous gap', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedActivations(workspaceDir, 18);
    const observed: ActivePrinciplePromptResult[] = [];
    const event: HostEvent = { kind: 'before_prompt_build', source: 'codex:test', rawPayload: {},
      context: {workspaceDir, sessionId: 'sess-deferred', turnId: 'turn-1', promptContent: 'verify release invariants',
        modelContext: {contextTokenBudget: 200_000, contextWindowSource: 'model'}},
    };
    for (const deferredAdaptiveGap of [undefined, true] as const) {
      await createProductionHostRuntime({hostKind: 'codex', ...(deferredAdaptiveGap ? {deferredAdaptiveGap} : {}),
        beforePromptBuild(ev, prompt) {observed.push(prompt); return prompt.additionalContext
          ? {decision: 'modify', source: ev.source, additionalContext: prompt.additionalContext}
          : {decision: 'allow', source: ev.source};},
      }).dispatch(event);
    }
    expect(observed[0]?.tieredSelection?.scorerBackend).toBe('local_symbolic');
    expect(observed[1]?.tieredSelection).toBeUndefined();
    expect(observed[1]?.principleIds).toHaveLength(18);
  });

  it('keeps Always-On tiers but neither consults nor updates the session scorer on unbound OpenClaw input', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivations(workspaceDir, 8);
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const lookup = vi.spyOn(coordinator, 'getCachedScoresForTurn');
    const schedule = vi.spyOn(coordinator, 'scheduleBackgroundRefresh');
    const fetchImpl = vi.fn(async () => new Response('', {status: 503}));
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'openclaw',
      sessionSelection: { coordinator, model: TEST_MODEL, alwaysOnPrincipleIds: new Set([pids[7]!]), fetchImpl },
      async beforePromptBuild(event, prompt) {
        observed.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    const context = {
      workspaceDir, sessionId: 'sess-transient', turnId: 'run-only',
      promptContent: 'private prepared context',
      modelContext: { contextTokenBudget: 40_000, contextWindowSource: 'model' as const },
    };
    const event = {kind: 'before_prompt_build' as const, source: 'test', rawPayload: {}};
    await runtime.dispatch({...event, context: {...context, transientPromptInput: true}});
    expect(observed[0]?.tieredSelection).toMatchObject({cacheLookup: 'transient_input', refreshScheduled: false});
    expect(observed[0]?.principleIds).toContain(pids[7]);
    expect(lookup).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    // A separate, genuinely identified current instruction still takes the
    // existing remote scoring path. No prepared context becomes its anchor.
    await runtime.dispatch({...event, context: {...context, turnId: 'admitted-1', promptContent: 'check relevant invariants'}});
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({currentInstruction: 'check relevant invariants', turnId: 'admitted-1'}));
  });

  it('runs cold-start fallback on turn 1, populates cache asynchronously, and serves Always-On + scored match on turn 2 continuation', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivations(workspaceDir, 8);
    const alwaysOnPid = pids[0]!;
    const targetPid = pids[6]!; // #7 — would be dropped under FIFO/tight budget without relevance

    const fetchCalls: number[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      fetchCalls.push(1);
      const body = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      const parsedState = JSON.parse(body.state) as { candidates: { ref: string; text: string }[] };
      const answers: Record<string, { type: 'noul'; noul: number }> = {
        [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: { type: 'noul', noul: 0.05 },
      };
      for (const c of parsedState.candidates) {
        answers[candidateQuestionId(c.ref)] = {
          type: 'noul',
          noul: c.text.includes('Trigger scenario 7') ? 0.96 : 0.1,
        };
      }
      return new Response(
        JSON.stringify({ model: TEST_MODEL.model, provider: TEST_MODEL.provider, answers }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observedPrompts: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: {
        coordinator,
        model: TEST_MODEL,
        alwaysOnPrincipleIds: new Set([alwaysOnPid]),
        fetchImpl,
      },
      async beforePromptBuild(event, prompt) {
        observedPrompts.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });

    const makePromptEvent = (turnId: string, promptContent: string, windowTokens: number): HostEvent => ({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-wiring-1',
        turnId,
        promptContent,
        modelContext: {
          contextTokenBudget: windowTokens,
          contextWindowSource: 'model',
        },
      },
    });

    // Turn 1: 40K window → 2000-char budget (8 principles ~2600 chars → over budget).
    await runtime.dispatch(makePromptEvent('turn-1', '请帮我处理 Trigger scenario 7 相关的变更检查', 40_000));
    expect(observedPrompts).toHaveLength(1);
    const turn1 = observedPrompts[0]!;
    expect(turn1.tieredSelection?.mode).toBe('fallback_scan');
    expect(turn1.tieredSelection?.cacheLookup).toBe('cold_start');
    expect(turn1.tieredSelection?.refreshScheduled).toBe(true);
    expect(turn1.principleIds).toContain(alwaysOnPid);

    await coordinator.flush(workspaceDir, 'sess-wiring-1');
    expect(fetchCalls).toHaveLength(1);

    // Turn 2: short continuation ("继续") — zero new Decisions calls, uses cached scores.
    await runtime.dispatch(makePromptEvent('turn-2', '继续', 40_000));
    expect(observedPrompts).toHaveLength(2);
    const turn2 = observedPrompts[1]!;
    expect(turn2.tieredSelection?.mode).toBe('scored_tiered');
    expect(turn2.tieredSelection?.cacheLookup).toBe('hit_ok');
    expect(turn2.tieredSelection?.refreshScheduled).toBe(false);
    expect(turn2.tieredSelection?.refreshReason).toBe('short_continuation');
    expect(turn2.principleIds).toEqual([alwaysOnPid, targetPid]);
    expect(fetchCalls).toHaveLength(1);

    // Turn 3: under-budget small corpus (8 <= 15, 1M window → 16000 chars) — zero drops, zero Decisions calls.
    await runtime.dispatch(makePromptEvent('turn-3', '换一个全新的主题测试预算充足时的直通行为', 1_000_000));
    expect(observedPrompts).toHaveLength(3);
    const turn3 = observedPrompts[2]!;
    expect(turn3.tieredSelection?.mode).toBe('under_budget_passthrough');
    expect(turn3.tieredSelection?.refreshScheduled).toBe(false);
    expect(turn3.principleIds).toHaveLength(8);
    expect(fetchCalls).toHaveLength(1);
  });

  it('scale-aware corpus (>15 items): schedules background refresh even under a 16K budget and filters on turn 2', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivations(workspaceDir, 18);
    const alwaysOnPid = pids[0]!;
    const targetPid = pids[15]!; // #16

    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      const parsedState = JSON.parse(body.state) as { candidates: { ref: string; text: string }[] };
      const answers: Record<string, { type: 'noul'; noul: number }> = {
        [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: { type: 'noul', noul: 0.05 },
      };
      for (const c of parsedState.candidates) {
        answers[candidateQuestionId(c.ref)] = {
          type: 'noul',
          noul: c.text.includes('Trigger scenario 16') ? 0.95 : 0.1,
        };
      }
      return new Response(
        JSON.stringify({ model: TEST_MODEL.model, provider: TEST_MODEL.provider, answers }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: {
        coordinator,
        model: TEST_MODEL,
        alwaysOnPrincipleIds: new Set([alwaysOnPid]),
        fetchImpl,
      },
      beforePromptBuild: captureInto(observed),
    });

    const makeLargeBudgetEvent = (turnId: string, promptContent: string): HostEvent => ({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-scale-18',
        turnId,
        promptContent,
        modelContext: { contextTokenBudget: 1_000_000, contextWindowSource: 'model' },
      },
    });

    // Turn 1: all 18 principles fit in 16000 chars, so cold start passes through,
    // yet background refresh IS scheduled because corpus > 15 (17 situational
    // directives batched into 2 Decisions requests).
    await runtime.dispatch(makeLargeBudgetEvent('turn-1', '请处理 Trigger scenario 16 相关任务'));
    expect(observed[0]!.tieredSelection?.mode).toBe('under_budget_passthrough');
    expect(observed[0]!.tieredSelection?.refreshScheduled).toBe(true);
    await coordinator.flush(workspaceDir, 'sess-scale-18');
    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(1);

    // Turn 2: cached scores are active; corpus > 15 enforces scored_tiered filtering
    // even though all 18 would physically fit inside the 16000-char budget.
    await runtime.dispatch(makeLargeBudgetEvent('turn-2', '继续'));
    expect(observed[1]!.tieredSelection?.mode).toBe('scored_tiered');
    expect(observed[1]!.principleIds).toEqual([alwaysOnPid, targetPid]);
  });
});

function promptEvent(workspaceDir: string, sessionId: string, promptContent: string): HostEvent {
  return {
    kind: 'before_prompt_build',
    source: 'codex:before_prompt_build',
    rawPayload: {},
    context: {
      workspaceDir,
      sessionId,
      turnId: 'turn-1',
      promptContent,
      // 40K window resolves to 2000 chars under v3 policy (10000 @ 200K),
      // exercising over-budget overflow on an 8-directive fixture.
      modelContext: { contextTokenBudget: 40_000, contextWindowSource: 'model' },
    },
  };
}

/** Records the assembled prompt and answers the hook the way an ordinary host would. */
function captureInto(seen: ActivePrinciplePromptResult[]) {
  return async (event: HostEvent, prompt: ActivePrinciplePromptResult) => {
    seen.push(prompt);
    return { decision: 'modify' as const, source: event.source, additionalContext: prompt.additionalContext };
  };
}

describe('synchronous host deadline wired into prompt dispatch', () => {
  it('still emits the ordinary fallback and performs no transport after the host deadline', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedActivations(workspaceDir, 8);
    const fetchImpl = vi.fn(async () => new Response('unexpected request', { status: 500 }));
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observed: ActivePrinciplePromptResult[] = [];
    await createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: { coordinator, model: TEST_MODEL, fetchImpl },
      sessionSelectionDeadlineAt: Date.now() - 1,
      beforePromptBuild: captureInto(observed),
    }).dispatch(promptEvent(workspaceDir, 'sess-deadline', '请帮我核实数据库迁移以及恢复步骤'));
    await coordinator.flush(workspaceDir, 'sess-deadline');
    expect(observed[0]?.additionalContext).toContain('Directive #');
    expect(observed[0]?.tieredSelection).toMatchObject({
      mode: 'fallback_scan', refreshScheduled: false, refreshReason: 'host_deadline_exceeded',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('PR #3108 review fix 4 — a placeholder sessionId never keys the session selection cache', () => {
  const SKIP_WARNING = 'session_selection_skipped: session_id_unavailable; nextAction=pass_a_real_session_id';

  /** Everything but the warnings is strictly equal to the ordinary pack; warnings = baseline + the skip reason. */
  function expectWithSkipWarning(result: ActivePrinciplePromptResult, baseline: ActivePrinciplePromptResult): void {
    const { warnings, ...rest } = result;
    const { warnings: baselineWarnings, ...baselineRest } = baseline;
    expect(rest).toEqual(baselineRest);
    expect([...warnings].sort()).toEqual([...baselineWarnings, SKIP_WARNING].sort());
  }

  it('skips tiered selection with an observable warning, sends nothing, and injects exactly the ordinary pack', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedActivations(workspaceDir, 8);
    const promptContent = '请帮我处理 Trigger scenario 7 相关的变更检查';

    const baselinePrompts: ActivePrinciplePromptResult[] = [];
    const baselineConfig = getDefaultPdConfig();
    baselineConfig.sessionSelection = {enabled: false};
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(baselineConfig));
    await createProductionHostRuntime({ hostKind: 'codex', beforePromptBuild: captureInto(baselinePrompts) })
      .dispatch(promptEvent(workspaceDir, 'sess-baseline', promptContent));
    const baseline = baselinePrompts[0]!;
    // Control for the baseline: 8 directives exceed the 2000-char budget with the selector explicitly disabled.
    expect(baseline.truncated).toBe(true);
    expect(baseline.tieredSelection).toBeUndefined();

    const fetchImpl = vi.fn(async () => new Response('upstream error', { status: 500 }));
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: { coordinator, model: TEST_MODEL, fetchImpl },
      beforePromptBuild: captureInto(observed),
    });

    // 'openclaw:session-unavailable' is the OpenClaw adapter's sentinel for "the host bound no
    // session"; before the fix every such conversation of a workspace shared one cache entry.
    const placeholders = ['openclaw:session-unavailable', 'unknown'];
    for (const placeholder of placeholders) {
      await runtime.dispatch(promptEvent(workspaceDir, placeholder, promptContent));
    }
    expect(observed).toHaveLength(placeholders.length);
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const result of observed) {
      expect(result.tieredSelection).toBeUndefined();
      expectWithSkipWarning(result, baseline);
    }

    // `dispatch` rejects an empty, blank or non-string id at its own route guard, so those only
    // reach the builder from direct callers — which have no guard in front of them.
    for (const unavailable of ['', '   ', undefined] as unknown[]) {
      const direct = await buildActivePrinciplePromptContext({
        workspaceDir,
        sessionSelection: { coordinator, sessionId: unavailable as string, model: TEST_MODEL, fetchImpl },
      });
      expect(direct.tieredSelection).toBeUndefined();
      expect(direct.warnings).toContain(SKIP_WARNING);
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    // Positive control: with a real session id the same opt-in runs the tiered selection.
    await runtime.dispatch(promptEvent(workspaceDir, 'sess-real', promptContent));
    expect(observed[placeholders.length]!.tieredSelection).toMatchObject({
      mode: 'fallback_scan', cacheLookup: 'cold_start', refreshScheduled: true,
    });
    await coordinator.flush(workspaceDir, 'sess-real');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('PR #3108 review fixes 1 + 2 — receipt and rotation fields describe the pack that was actually delivered', () => {
  /**
   * Eight ~320-char directives under the 2000-char budget: six fit, so the tiered fallback pack
   * (which continues past a non-fit, like fair rotation) is the first SIX of the scan order.
   */
  const SEEDS: readonly ActivationSeed[] = Array.from({ length: 8 }, (_, i) => ({
    statement: defaultStatement(i + 1),
    // Owner approval annotates the directive (it changes the rendered cost), so every principle
    // is approved: costs stay uniform and any of them can be the adaptive target.
    approved: true,
  }));
  const target = (index: number) => ({ artifactId: `art-${index + 1}`, activationId: `act-${index + 1}` });
  /** The no-facts default budget is 4000 chars; 2000 is what a 64K host window resolves to. */
  const TIGHT_BUDGET = { ...resolvePromptBudget(), budgetChars: 2000 };
  const sessionSelection = () => ({
    coordinator: new SessionPrincipleSelectionCoordinator(),
    sessionId: 'sess-1',
    turnId: 'turn-1',
    currentInstruction: '检查所有触发场景的变更影响',
  });

  async function seeded(): Promise<{ workspaceDir: string; pids: string[] }> {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, SEEDS);
    return { workspaceDir, pids };
  }

  it.each([undefined, 3])('roundKey=%s: a target already in the tiered pack keeps the receipt and carries no rotation facts', async (roundKey) => {
    const { workspaceDir, pids } = await seeded();
    const result = await buildActivePrinciplePromptContext({
      workspaceDir,
      promptBudget: TIGHT_BUDGET,
      ...(roundKey !== undefined ? { roundKey } : {}),
      sessionSelection: sessionSelection(),
      adaptivePriority: target(3),
    });
    // The delivered pack IS the tiered pack, so the receipt describes it and stays.
    expect(result.adaptivePacking?.status).toBe('target_present');
    expect(result.additionalContext).toBe(result.adaptivePacking?.nativeBaseline?.additionalContext);
    expect(result.principleIds).toContain(pids[3]);
    expect(result.tieredSelection).toEqual(result.adaptivePacking?.nativeBaseline?.tieredSelection);
    expect(result.tieredSelection).toMatchObject({ mode: 'fallback_scan', cacheLookup: 'cold_start' });
    // Fix 2: a tiered selection is not a rotation.
    expect(result).not.toHaveProperty('rotationStartIndex');
    expect(result).not.toHaveProperty('selectionRoundOrdinal');
  });

  it.each([undefined, 3])('roundKey=%s: an invalidated target falls back to the ORDINARY pack — no tiered receipt', async (roundKey) => {
    const { workspaceDir, pids } = await seeded();
    const aborted = new AbortController();
    aborted.abort();
    const result = await buildActivePrinciplePromptContext({
      workspaceDir,
      promptBudget: TIGHT_BUDGET,
      ...(roundKey !== undefined ? { roundKey } : {}),
      sessionSelection: sessionSelection(),
      adaptivePriority: target(3),
      signal: aborted.signal,
    });
    expect(result.adaptivePacking).toMatchObject({
      status: 'unavailable', reason: 'target_changed', displacedActivationIds: ['act-4'],
    });
    // Fix 1: the fallback is the ordinary rotation/FIFO pack of the remaining principles.
    expect(result).not.toHaveProperty('tieredSelection');
    expect(result.principleIds).not.toContain(pids[3]);

    // The delivered bytes are exactly that ordinary pack (same scan order, same budget, same renderer).
    const { principles, selfReportEnabled } = await readPromptActivationCandidates({ workspaceDir, includeAuthority: true });
    const n = principles.length;
    const start = roundKey === undefined ? 0 : roundKey % n;
    const scanOrder = principles.slice(start).concat(principles.slice(0, start))
      .filter((principle) => principle.activationId !== 'act-4');
    const expected = packSharedDirectives({
      scanOrder, budgetChars: result.budget, selfReportEnabled, continueOnNonFit: roundKey !== undefined,
    });
    expect(result.additionalContext).toBe(expected.additionalContext);
    expect(result.activationIds).toEqual(expected.included.map((principle) => principle.activationId));
    // Fix 2 counterpart: THIS pack really is a rotation when a round key drove it.
    expect(result.rotationStartIndex).toBe(roundKey === undefined ? undefined : start);
    expect(result.selectionRoundOrdinal).toBe(roundKey);
  });

  it.each([undefined, 3])('roundKey=%s: a prioritized target is packed by the ORDINARY packer — no tiered receipt', async (roundKey) => {
    const { workspaceDir } = await seeded();
    const input = {
      workspaceDir,
      promptBudget: TIGHT_BUDGET,
      ...(roundKey !== undefined ? { roundKey } : {}),
    };
    // Derive from the REAL tiered pack which principle is outside it (never a hand-tuned index).
    const native = await buildActivePrinciplePromptContext({ ...input, sessionSelection: sessionSelection() });
    const outside = SEEDS.findIndex((_, i) => !native.activationIds.includes(`act-${i + 1}`));
    expect(outside, 'fixture must leave a principle outside the tiered pack').toBeGreaterThan(-1);

    const result = await buildActivePrinciplePromptContext({
      ...input,
      sessionSelection: sessionSelection(),
      adaptivePriority: target(outside),
    });
    expect(result.adaptivePacking?.status).toBe('prioritized');
    expect(result.activationIds[0]).toBe(`act-${outside + 1}`);
    expect(result).not.toHaveProperty('tieredSelection');
    expect(result.rotationStartIndex).toBe(roundKey === undefined ? undefined : roundKey % 8);
    expect(result.selectionRoundOrdinal).toBe(roundKey);
  });

  it('preserves baseline pins in priority repack and excludes an invalidated pinned target', async () => {
    const { workspaceDir, pids } = await seeded();
    const sessionSelection = {
      sessionId: 'sess-pin-adaptive', turnId: 'turn-1',
      alwaysOnPrincipleIds: new Set([pids[7]!, pids[6]!]),
    };
    const input = { workspaceDir, promptBudget: TIGHT_BUDGET, sessionSelection };
    const baseline = await buildActivePrinciplePromptContext(input);
    expect(baseline.principleIds).toContain(pids[7]);
    expect(baseline.principleIds).toContain(pids[6]);
    const outside = pids.findIndex((id) => !baseline.principleIds.includes(id));
    expect(outside).toBeGreaterThanOrEqual(0);
    const prioritized = await buildActivePrinciplePromptContext({ ...input, adaptivePriority: target(outside) });
    expect(prioritized.adaptivePacking?.status).toBe('prioritized');
    expect(prioritized.principleIds).toContain(pids[outside]);
    expect(prioritized.principleIds).toContain(pids[7]);
    expect(prioritized.principleIds).toContain(pids[6]);
    expect(prioritized.additionalContext.length).toBeLessThanOrEqual(prioritized.budget);

    const aborted = new AbortController();
    aborted.abort();
    const fallback = await buildActivePrinciplePromptContext({ ...input, adaptivePriority: target(7), signal: aborted.signal });
    expect(fallback.adaptivePacking).toMatchObject({ status: 'unavailable', reason: 'target_changed' });
    expect(fallback.principleIds).not.toContain(pids[7]);
    expect(fallback.principleIds).toContain(pids[6]);
    expect(fallback.additionalContext.length).toBeLessThanOrEqual(fallback.budget);
  });

  it('a tiered selection under a round key emits no rotation facts — down to the injected event', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedActivations(workspaceDir, 8);
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const tiered = await buildActivePrinciplePromptContext({
      workspaceDir,
      promptBudget: TIGHT_BUDGET,
      roundKey: 3,
      sessionSelection: { coordinator, sessionId: 'sess-1', turnId: 'turn-1' },
    });
    expect(tiered.tieredSelection?.mode).toBe('fallback_scan');
    // The policy label is deliberately untouched (a `session_tiered_v1` policy is a separate change).
    expect(tiered.selectionPolicy).toBe('fair_rotation_v1');
    expect(tiered).not.toHaveProperty('rotationStartIndex');
    expect(tiered).not.toHaveProperty('selectionRoundOrdinal');

    // Control: the same round key without the opt-in still reports the rotation it really used.
    const plain = await buildActivePrinciplePromptContext({ workspaceDir, promptBudget: TIGHT_BUDGET, roundKey: 3 });
    expect(plain).toMatchObject({ rotationStartIndex: 3, selectionRoundOrdinal: 3 });

    // The injected event is the downstream reader of those fields.
    const emitted: Record<string, unknown>[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'openclaw',
      roundKeyProvider: () => 3,
      sessionSelection: { coordinator },
      events: {
        recordRuntimeActivationsInjected: (data) => { emitted.push(data as unknown as Record<string, unknown>); },
        recordToolCall: () => {},
      },
    });
    await runtime.dispatch({
      kind: 'before_prompt_build',
      source: 'openclaw:before_prompt_build',
      rawPayload: {},
      context: {
        sessionId: 'sess-2',
        workspaceDir,
        turnId: 'turn-1',
        modelContext: { contextTokenBudget: 40_000, contextWindowSource: 'model' },
      },
    } as unknown as HostEvent);
    expect(emitted).toHaveLength(1);
    // Over budget, so a rotation would have been a material fact had one produced this pack.
    expect(emitted[0]).toMatchObject({ selectionPolicy: 'fair_rotation_v1', droppedActivationIds: expect.any(Array) });
    expect(emitted[0]).not.toHaveProperty('rotationStartIndex');
    expect(emitted[0]).not.toHaveProperty('selectionRoundOrdinal');
  });
});

describe('PR #3108 review fix 7 — a refresh wave scores only what a score can change', () => {
  /** Decisions mock that records the candidate texts of every request and scores 0.9 for all. */
  function recordingDecisionsFetch(): { fetchImpl: typeof fetch; candidateTexts: string[][] } {
    const candidateTexts: string[][] = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const request = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      const parsedState = JSON.parse(request.state) as { candidates: { ref: string; text: string }[] };
      candidateTexts.push(parsedState.candidates.map((candidate) => candidate.text));
      const answers: Record<string, { type: 'noul'; noul: number }> = {
        [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: { type: 'noul', noul: 0.05 },
      };
      for (const candidate of parsedState.candidates) {
        answers[candidateQuestionId(candidate.ref)] = { type: 'noul', noul: 0.9 };
      }
      return new Response(
        JSON.stringify({ model: TEST_MODEL.model, provider: TEST_MODEL.provider, answers }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    return { fetchImpl, candidateTexts };
  }

  it('never sends an Always-On principle or a directive that cannot fit, and still serves the whole corpus from the cache', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'ALWAYS_ON_DIRECTIVE: restate the task goal and its boundaries before any workspace mutation.' },
      { statement: `OVERSIZED_DIRECTIVE ${'x'.repeat(2500)}` },
      ...Array.from({ length: 7 }, (_, i) => ({
        statement: `SITUATIONAL_DIRECTIVE_${i + 1}: verify invariant ${i + 1} of the release pipeline before changing it.`,
      })),
    ]);
    const alwaysOnPid = pids[0]!;
    const oversizedPid = pids[1]!;
    const { fetchImpl, candidateTexts } = recordingDecisionsFetch();
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: {
        coordinator, model: TEST_MODEL, alwaysOnPrincipleIds: new Set([alwaysOnPid]), fetchImpl,
      },
      beforePromptBuild: captureInto(observed),
    });

    // Turn 1: the 8 fit-eligible directives overflow the 2000-char budget, so a wave is due.
    await runtime.dispatch(promptEvent(workspaceDir, 'sess-scoring', '请检查发布流水线的变更影响并补齐验证'));
    expect(observed[0]!.tieredSelection).toMatchObject({ mode: 'fallback_scan', refreshScheduled: true });
    await coordinator.flush(workspaceDir, 'sess-scoring');

    // Only the 7 situational directives leave the machine — in ONE request.
    expect(candidateTexts).toHaveLength(1);
    expect(candidateTexts[0]).toHaveLength(7);
    for (const text of candidateTexts[0]!) expect(text).toContain('SITUATIONAL_DIRECTIVE_');
    expect(candidateTexts.flat().join('\n')).not.toContain('ALWAYS_ON_DIRECTIVE');
    expect(candidateTexts.flat().join('\n')).not.toContain('OVERSIZED_DIRECTIVE');

    // Turn 2: the cache was keyed by the WHOLE corpus, so this lookup hits. The Always-On
    // principle is packed by tier without a score; the oversized one stays withheld.
    await runtime.dispatch(promptEvent(workspaceDir, 'sess-scoring', '继续'));
    expect(observed[1]!.tieredSelection).toMatchObject({ mode: 'scored_tiered', cacheLookup: 'hit_ok' });
    expect(observed[1]!.principleIds[0]).toBe(alwaysOnPid);
    expect(observed[1]!.principleIds.length).toBeGreaterThan(1);
    expect(observed[1]!.principleIds).not.toContain(oversizedPid);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('schedules no wave — and says why — when no directive needs a score', async () => {
    const workspaceDir = makeTempWorkspace();
    // Eight Always-On directives overflow the budget, so the plan is NOT a passthrough…
    const pids = await seedActivations(workspaceDir, 8);
    const fetchImpl = vi.fn(async () => new Response('upstream error', { status: 500 }));
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: { coordinator, model: TEST_MODEL, alwaysOnPrincipleIds: new Set(pids), fetchImpl },
      beforePromptBuild: captureInto(observed),
    });

    await runtime.dispatch(promptEvent(workspaceDir, 'sess-always-on', '请检查发布流水线的变更影响并补齐验证'));
    // …but a score decides nothing in it: no request leaves the machine, and the receipt says so.
    expect(observed[0]!.truncated).toBe(true);
    expect(observed[0]!.tieredSelection).toMatchObject({
      mode: 'fallback_scan', refreshScheduled: false, refreshReason: 'nothing_to_score',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('PR #3108 review fix 8 — without the sessionSelection opt-in every injected byte is unchanged', () => {
  /**
   * sha256(additionalContext) + '|' + activationIds, updated for Three-Mode
   * Epistemic Protocol header + compact `when="..."` attribute, including the
   * intentional conditional MCP tool-availability wording. All 9 selected
   * activation-id tuples stay identical. The restricted-output receipt edit
   * preserves footer length and all nine tuples.
   */
  const EXPECTED_BYTES: Record<string, string> = {
    fifo_default_budget: '0e547ab29d8b217543cd6477ef7453ca414a32b4c0c667fd61a98363739a47e6|act-1,act-2,act-3,act-4,act-5,act-6,act-7,act-8',
    fifo: 'd4875ffa9091117e077507478da617136473d0786ee4c121af0ef59cd26c813c|act-1,act-2,act-3,act-4',
    rotation_0: '8b8dd30998837c0cfeadef3e90a50dac1619d082e0c5010525d4896ad96768f3|act-1,act-2,act-3,act-4,act-6',
    rotation_3: 'e0336f02ad1920275ac3c6f9747569c8093fe6dd592c3bed8b8c7e076bf29587|act-4,act-5,act-6',
    rotation_7: '250d0aec81ae497c99d40f9ff2f7a3e834f4b0e8292f4a62c763c30878070f7c|act-8,act-1,act-2,act-3,act-4',
    adaptive_target_present: 'd4875ffa9091117e077507478da617136473d0786ee4c121af0ef59cd26c813c|act-1,act-2,act-3,act-4',
    adaptive_prioritized: '213927e844eab839342058e5efad8c00c3b1ba7475cbecaa92035d32f423efaa|act-5,act-1,act-2',
    adaptive_target_changed: 'ee9df135fd2ce3c8ee7e23984d3ef8ddae9ef1eb01102d2fed7f4ddfd8b0fd23|act-2,act-3,act-4',
    rotation_3_adaptive_target_changed: 'e0336f02ad1920275ac3c6f9747569c8093fe6dd592c3bed8b8c7e076bf29587|act-4,act-5,act-6',
  };
  const TIGHT_BUDGET = { ...resolvePromptBudget(), budgetChars: 2000 };
  const SEEDS: readonly ActivationSeed[] = [
    { statement: '回答前先复述任务目标与边界条件，再执行任何工作区变更。', approved: true },
    { statement: `Escape <all> & "every" special 'character' before rendering — 参数化查询不得拼接 SQL。`, approved: true },
    { statement: '🚨 Ship gates: run the full verification suite before handoff and record the real output.', approved: true },
    { statement: 'A shorter directive.', approved: true },
    { statement: 'x'.repeat(420), approved: true },
    { statement: '保持证据可追溯：任何治理决定都必须能回溯到对应的 Owner 指令与时间点，不得凭印象补写。', approved: true },
    { statement: 'Never delete evidence you did not create; preservation is the default.', approved: true },
    { statement: '汇报真实结果：失败就写失败，跳过就写跳过。', approved: true },
  ];

  it('keeps FIFO, rotation, and every adaptive outcome byte-identical', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedActivationSet(workspaceDir, SEEDS);
    const target = (index: number) => ({ artifactId: `art-${index + 1}`, activationId: `act-${index + 1}` });
    type PromptInput = Omit<Parameters<typeof buildActivePrinciplePromptContext>[0], 'workspaceDir'>;
    const build = (input: PromptInput) =>
      buildActivePrinciplePromptContext({ workspaceDir, ...input });

    // The target of the "prioritized" case must be OUTSIDE the FIFO pack; derive it from the real
    // pack instead of hand-tuning sizes.
    const fifo = await build({ promptBudget: TIGHT_BUDGET });
    const outside = SEEDS.findIndex((_, i) => !fifo.activationIds.includes(`act-${i + 1}`));
    expect(outside, 'fixture must overflow the tight budget').toBeGreaterThan(-1);

    const aborted = new AbortController();
    aborted.abort();
    const cases: Record<string, { input: PromptInput; adaptiveStatus?: string }> = {
      fifo_default_budget: { input: {} },
      fifo: { input: { promptBudget: TIGHT_BUDGET } },
      rotation_0: { input: { promptBudget: TIGHT_BUDGET, roundKey: 0 } },
      rotation_3: { input: { promptBudget: TIGHT_BUDGET, roundKey: 3 } },
      rotation_7: { input: { promptBudget: TIGHT_BUDGET, roundKey: 7 } },
      adaptive_target_present: { input: { promptBudget: TIGHT_BUDGET, adaptivePriority: target(0) }, adaptiveStatus: 'target_present' },
      adaptive_prioritized: { input: { promptBudget: TIGHT_BUDGET, adaptivePriority: target(outside) }, adaptiveStatus: 'prioritized' },
      adaptive_target_changed: { input: { promptBudget: TIGHT_BUDGET, adaptivePriority: target(0), signal: aborted.signal }, adaptiveStatus: 'unavailable' },
      rotation_3_adaptive_target_changed: { input: { promptBudget: TIGHT_BUDGET, roundKey: 3, adaptivePriority: target(0), signal: aborted.signal }, adaptiveStatus: 'unavailable' },
    };

    const actual: Record<string, string> = {};
    for (const [name, { input, adaptiveStatus }] of Object.entries(cases)) {
      const result = await build(input);
      expect(result.tieredSelection, name).toBeUndefined();
      if (adaptiveStatus !== undefined) expect(result.adaptivePacking?.status, name).toBe(adaptiveStatus);
      const digest = createHash('sha256').update(result.additionalContext).digest('hex');
      actual[name] = `${digest}|${result.activationIds.join(',')}`;
    }
    expect(Object.keys(actual).sort()).toEqual(Object.keys(EXPECTED_BYTES).sort());
    for (const [name, value] of Object.entries(actual)) {
      expect(value, name).toBe(EXPECTED_BYTES[name]);
    }
  });
});

describe('Step 2 production wiring — cross-process SQLite session cache + KV-Cache canonical order', () => {
  it('survives across separate host-runtime processes and emits canonical principleId order', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivations(workspaceDir, 18);
    const alwaysOnPid = pids[0]!;
    const targetHighPid = pids[15]!; // #16 (000000000016)
    const targetHigherPid = pids[6]!; // #7 (000000000007)

    let fetchCount = 0;
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      fetchCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      const parsedState = JSON.parse(body.state) as { candidates: { ref: string; text: string }[] };
      const answers: Record<string, { type: 'noul'; noul: number }> = {
        [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: { type: 'noul', noul: 0.05 },
      };
      for (const c of parsedState.candidates) {
        // #16 has a higher score (0.96) than #7 (0.85), yet canonical order must emit #7 before #16.
        answers[candidateQuestionId(c.ref)] = {
          type: 'noul',
          noul: c.text.includes('Trigger scenario 16')
            ? 0.96
            : c.text.includes('Trigger scenario 7')
              ? 0.85
              : 0.1,
        };
      }
      return new Response(
        JSON.stringify({ model: TEST_MODEL.model, provider: TEST_MODEL.provider, answers }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const makeEvent = (turnId: string, promptContent: string): HostEvent => ({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-cross-proc-1',
        turnId,
        promptContent,
        modelContext: { contextTokenBudget: 1_000_000, contextWindowSource: 'model' },
      },
    });

    // Process 1: cold start, schedules background scoring, persists to SQLite.
    const coordinator1 = new SessionPrincipleSelectionCoordinator({ persistentCache: true });
    const observed1: ActivePrinciplePromptResult[] = [];
    const runtime1 = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelectionDeadlineAt: Date.now() + 4200,
      sessionSelection: {
        coordinator: coordinator1,
        model: TEST_MODEL,
        alwaysOnPrincipleIds: new Set([alwaysOnPid]),
        fetchImpl,
      },
      async beforePromptBuild(event, prompt) {
        observed1.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await runtime1.dispatch(makeEvent('turn-1', '检查 Trigger scenario 7 和 Trigger scenario 16 的约束'));
    expect(observed1[0]?.tieredSelection?.cacheLookup).toBe('cold_start');
    await coordinator1.flush(workspaceDir, 'sess-cross-proc-1');
    const callsAfterTurn1 = fetchCount;
    expect(callsAfterTurn1).toBeGreaterThan(0);

    // Process 2: brand new coordinator & runtime instance (simulating Codex/WorkBuddy subprocess).
    const coordinator2 = new SessionPrincipleSelectionCoordinator({ persistentCache: true });
    const observed2: ActivePrinciplePromptResult[] = [];
    const runtime2 = createProductionHostRuntime({
      hostKind: 'codex',
      sessionSelection: {
        coordinator: coordinator2,
        model: TEST_MODEL,
        alwaysOnPrincipleIds: new Set([alwaysOnPid]),
        fetchImpl,
      },
      async beforePromptBuild(event, prompt) {
        observed2.push(prompt);
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await runtime2.dispatch(makeEvent('turn-2', '继续'));
    const turn2 = observed2[0]!;
    expect(turn2.tieredSelection?.mode).toBe('scored_tiered');
    expect(turn2.tieredSelection?.cacheLookup).toBe('hit_ok');
    expect(turn2.tieredSelection?.refreshScheduled).toBe(false);
    // Always-On (#1) first, then canonical principleId ASC (#7 before #16) despite #16 having higher score.
    expect(turn2.principleIds).toEqual([alwaysOnPid, targetHigherPid, targetHighPid]);
    expect(fetchCount).toBe(callsAfterTurn1);
  });
});

describe('SPEC v0.4 PR 1 — local_lexical production wiring & trigger_pattern read contract', () => {
  function writeConfigWithSessionSelection(
    workspaceDir: string,
    sessionSelection: NonNullable<ReturnType<typeof getDefaultPdConfig>['sessionSelection']>,
  ): void {
    const cfg = getDefaultPdConfig();
    fs.writeFileSync(
      path.join(workspaceDir, '.pd', 'config.yaml'),
      yaml.dump({ ...cfg, sessionSelection }),
      'utf8',
    );
  }

  function seedPrinciplesTable(workspaceDir: string, rows: readonly { id: string; triggerPattern: string }[]): void {
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    try {
      const db = conn.getDb();
      const now = new Date(Date.UTC(2026, 11, 30, 0, 0, 0)).toISOString();
      const insert = db.prepare(
        `INSERT OR REPLACE INTO principles (id, trigger_pattern, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)`,
      );
      for (const row of rows) {
        insert.run(row.id, row.triggerPattern, now, now);
      }
    } finally {
      conn.close();
    }
  }

  it('reads principles.trigger_pattern from state.db, filters irrelevant rules, protects alwaysOn, and forwards recentToolNames', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'Always-on governance rule: restate goal before changing files.', approved: true },
      { statement: 'Database migration rule: write reversible SQL migrations with backup.', approved: true },
      { statement: 'Kubernetes deploy rule: use canary rollout before full traffic.', approved: true },
      { statement: 'Frontend typography rule: maintain dark mode contrast tokens.', approved: true },
      { statement: 'Git commit rule: inspect git diff before staging changes.', approved: true },
    ]);
    const alwaysOnPid = pids[0]!;
    const dbPid = pids[1]!;
    const k8sPid = pids[2]!;
    const uiPid = pids[3]!;
    const gitPid = pids[4]!;

    seedPrinciplesTable(workspaceDir, [
      { id: alwaysOnPid, triggerPattern: 'kw:nevermatch_alwayson' },
      { id: dbPid, triggerPattern: 'tool:psql | kw:数据库,迁移,备份' },
      { id: k8sPid, triggerPattern: 'tool:kubectl | kw:部署,灰度,容器' },
      { id: uiPid, triggerPattern: 'tool:storybook | kw:样式,对比度,深色模式' },
      { id: gitPid, triggerPattern: 'tool:git | kw:提交,暂存区,diff' },
    ]);

    writeConfigWithSessionSelection(workspaceDir, {
      enabled: true,
      backend: 'local_lexical',
      alwaysOnPrincipleIds: [alwaysOnPid],
    });

    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      beforePromptBuild: captureInto(observed),
    });

    await runtime.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-lexical-1',
        turnId: 'turn-1',
        promptContent: '准备做数据库迁移并检查备份',
        recentToolNames: ['read', 'bash', 'kubectl'],
        modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' },
      },
    });

    const res1 = observed[0]!;
    expect(res1.tieredSelection).toMatchObject({
      mode: 'scored_tiered',
      cacheLookup: 'hit_ok',
      refreshScheduled: false,
      refreshReason: 'local_lexical',
      scorerBackend: 'local_lexical',
      inheritedContinuation: false,
    });
    // Always-On survives despite zero lexical score; db matches keywords/text; k8s matches forwarded recentToolNames ('kubectl'); ui & git are filtered out.
    expect(res1.principleIds).toContain(alwaysOnPid);
    expect(res1.principleIds).toContain(dbPid);
    expect(res1.principleIds).toContain(k8sPid);
    expect(res1.principleIds).not.toContain(uiPid);
    expect(res1.principleIds).not.toContain(gitPid);

    // injectedExpectations match the exact rendered principle set.
    const expectedActivationIds = res1.activationIds;
    expect(res1.injectedExpectations?.map((e) => e.activationId)).toEqual(expectedActivationIds);
    expect(res1.injectedExpectationsOverflow ?? 0).toBe(0);
    for (const exp of res1.injectedExpectations ?? []) {
      expect(exp.bodyComplete).toBe(true);
      expect(res1.additionalContext).toContain(exp.bodyText);
    }

    // Chitchat turn with no tools keeps ONLY alwaysOn (dynamic count === 0).
    await runtime.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-lexical-chitchat',
        turnId: 'turn-1',
        promptContent: '你好早上好谢谢',
        modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' },
      },
    });
    const res2 = observed[1]!;
    expect(res2.principleIds).toEqual([alwaysOnPid]);
    expect(res2.tieredSelection?.scorerBackend).toBe('local_lexical');
    expect(res2.tieredSelection?.alwaysOnIncludedIds).toEqual(['act-1']);

    // Short continuation on sess-lexical-1 inherits previous dynamic ids.
    await runtime.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-lexical-1',
        turnId: 'turn-2',
        promptContent: '继续',
        modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' },
      },
    });
    const res3 = observed[2]!;
    expect(res3.tieredSelection?.inheritedContinuation).toBe(true);
    expect(res3.principleIds).toContain(alwaysOnPid);
    expect(res3.principleIds.length).toBeGreaterThan(1);

    // Transient input skips lexical scoring cleanly.
    await runtime.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-lexical-1',
        turnId: 'turn-3',
        promptContent: 'should not score',
        transientPromptInput: true,
        modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' },
      },
    });
    const res4 = observed[3]!;
    expect(res4.tieredSelection).toMatchObject({
      mode: 'under_budget_passthrough',
      cacheLookup: 'transient_input',
      refreshScheduled: false,
      refreshReason: 'local_lexical_skipped',
      scorerBackend: 'local_lexical',
    });
  });

  it('scores genuine unidentified OpenClaw text locally without saving it as history', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'Review data migrations.', approved: true }, { statement: 'Review typography.', approved: true },
    ]);
    seedPrinciplesTable(workspaceDir, [{ id: pids[0]!, triggerPattern: 'kw:migration' }, { id: pids[1]!, triggerPattern: 'kw:typography' }]);
    writeConfigWithSessionSelection(workspaceDir, { enabled: true, backend: 'local_lexical' });
    const observed: ActivePrinciplePromptResult[] = [];
    const priority = vi.fn();
    const gap = vi.fn();
    const runtime = createProductionHostRuntime({ hostKind: 'openclaw', adaptivePriorityProvider: priority, adaptiveGapProvider: gap, beforePromptBuild: (event, prompt) => {
      observed.push(prompt);
      return prompt.additionalContext ? { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext }
        : { decision: 'allow', source: event.source };
    } });
    const event: HostEvent = { kind: 'before_prompt_build', source: 'openclaw:before_prompt_build', rawPayload: {},
      context: { workspaceDir, sessionId: 'native-session', transientPromptInput: true,
        transientLocalInstruction: 'migration', modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' } } };
    await runtime.dispatch(event);
    expect(observed[0]?.tieredSelection).toMatchObject({ cacheLookup: 'transient_input', refreshScheduled: false, scorerBackend: 'local_lexical' });
    expect(observed[0]?.principleIds).toEqual([pids[0]]);
    await runtime.dispatch({ kind: 'before_prompt_build', source: 'openclaw:before_prompt_build', rawPayload: {},
      context: { workspaceDir, sessionId: 'native-session', turnId: 'real-turn', promptContent: '继续',
        modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' } } });
    expect(observed[1]?.tieredSelection?.inheritedContinuation).toBe(false);
    expect(observed[1]?.principleIds).toEqual([]);
    expect(priority).not.toHaveBeenCalled();
    expect(gap).not.toHaveBeenCalled();
  });

  it('locally scores genuine WorkBuddy submissions without generation ID, never storing transient history', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'Review migrations.', approved: true },
      { statement: 'Review typography.', approved: true },
    ]);
    seedPrinciplesTable(workspaceDir, [
      { id: pids[0]!, triggerPattern: 'kw:migration' },
      { id: pids[1]!, triggerPattern: 'kw:typography' },
    ]);
    writeConfigWithSessionSelection(workspaceDir, { enabled: true, backend: 'local_lexical' });
    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'workbuddy',
      beforePromptBuild(event, prompt) {
        observed.push(prompt);
        return prompt.additionalContext
          ? { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext }
          : { decision: 'allow', source: event.source };
      },
    });
    const event = (promptContent: string, turnId?: string, transientPromptInput?: true): HostEvent => ({
      kind: 'before_prompt_build', source: 'workbuddy:user_prompt_submit', rawPayload: {},
      context: { workspaceDir, sessionId: 'wb-session', promptContent, turnId, transientPromptInput,
        modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' } },
    });
    await runtime.dispatch(event('migration'));
    expect(observed.at(-1)?.principleIds).toEqual([pids[0]]);
    expect(observed.at(-1)?.tieredSelection).toMatchObject({
      cacheLookup: 'transient_input', refreshReason: 'local_lexical', refreshScheduled: false,
    });
    expect(fs.existsSync(path.join(workspaceDir, '.state', 'session-selection-cache.db'))).toBe(false);
    await runtime.dispatch(event('typography', 'r1'));
    expect(observed.at(-1)?.principleIds).toEqual([pids[1]]);
    await runtime.dispatch(event('migration'));
    expect(observed.at(-1)?.principleIds).toEqual([pids[0]]);
    await runtime.dispatch(event('继续', 'r2'));
    expect(observed.at(-1)?.principleIds).toEqual([pids[1]]);
    expect(observed.at(-1)?.tieredSelection?.inheritedContinuation).toBe(true);
    await runtime.dispatch(event('explicitly excluded context', undefined, true));
    expect(observed.at(-1)?.tieredSelection?.refreshReason).toBe('local_lexical_skipped');

    const coordinator = new SessionPrincipleSelectionCoordinator();
    const schedule = vi.spyOn(coordinator, 'scheduleBackgroundRefresh');
    const lookup = vi.spyOn(coordinator, 'getCachedScoresForTurn');
    const fetchImpl = vi.fn(async () => new Response('', { status: 500 }));
    await createProductionHostRuntime({
      hostKind: 'workbuddy', sessionSelection: { coordinator, model: TEST_MODEL, fetchImpl },
    }).dispatch(event('migration'));
    expect(schedule).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('inherits the latest delivery after an OpenClaw same-turn tool re-score, without advancing replay depth', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'Review migrations.', approved: true },
      { statement: 'Review deployments.', approved: true },
    ]);
    seedPrinciplesTable(workspaceDir, [
      { id: pids[0]!, triggerPattern: 'tool:psql' },
      { id: pids[1]!, triggerPattern: 'tool:kubectl' },
    ]);
    writeConfigWithSessionSelection(workspaceDir, {
      enabled: true, backend: 'local_lexical', maxDynamicItems: 1,
    });
    const observed: ActivePrinciplePromptResult[] = [];
    const emitted = vi.fn();
    async function dispatch(turnId: string, promptContent: string, recentToolNames: string[] = []) {
      // A freshly created runtime must see the shared SQLite continuation row.
      const runtime = createProductionHostRuntime({
        hostKind: 'openclaw',
        events: { recordRuntimeActivationsInjected: emitted, recordToolCall: vi.fn() },
        beforePromptBuild(event, prompt) {
          observed.push(prompt);
          return prompt.additionalContext
            ? { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext }
            : { decision: 'allow', source: event.source };
        },
      });
      await runtime.dispatch({
        kind: 'before_prompt_build', source: 'openclaw:before_prompt_build', rawPayload: {},
        context: { workspaceDir, sessionId: 'sess-native-rescore', turnId, promptContent, recentToolNames,
          modelContext: { contextTokenBudget: 200_000, contextWindowSource: 'model' } },
      });
      return observed.at(-1)!;
    }

    expect((await dispatch('r1', '执行检查', ['psql'])).principleIds).toEqual([pids[0]]);
    expect((await dispatch('r1', '执行检查', ['kubectl'])).principleIds).toEqual([pids[1]]);
    const next = await dispatch('r2', '继续');
    expect(next.principleIds).toEqual([pids[1]]);
    expect(next.tieredSelection?.inheritedContinuation).toBe(true);
    expect(emitted.mock.calls[1]?.[0]).toMatchObject({ scorerBackend: 'local_lexical', inheritedContinuation: false });
    expect(emitted.mock.calls[2]?.[0]).toMatchObject({ scorerBackend: 'local_lexical', inheritedContinuation: true });
    expect((await dispatch('r2', '继续')).principleIds).toEqual([pids[1]]);
    expect((await dispatch('r3', '继续')).principleIds).toEqual([pids[1]]);
    expect((await dispatch('r4', '继续')).principleIds).toEqual([pids[1]]);
    const fourth = await dispatch('r5', '继续');
    expect(fourth.principleIds).toEqual([]);
    expect(fourth.tieredSelection?.inheritedContinuation).toBe(false);
  });

  it('validates SQLite trigger-pattern rows independently and still scores a valid sibling', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'First directive alpha.', approved: true },
      { statement: 'Second directive beta.', approved: true },
    ]);
    seedPrinciplesTable(workspaceDir, [
      { id: pids[0]!, triggerPattern: 'kw:bad' },
      { id: pids[1]!, triggerPattern: 'kw:database-migration' },
    ]);
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    try {
      // SQLite's TEXT affinity can still return a BLOB, not a JavaScript string.
      conn.getDb().prepare('UPDATE principles SET trigger_pattern = ? WHERE id = ?')
        .run(Buffer.from('kw:database-migration'), pids[0]);
    } finally {
      conn.close();
    }
    const { principles, warnings } = await readPromptActivationCandidates({ workspaceDir, includeTriggerPatterns: true });
    expect(principles.find((principle) => principle.principleId === pids[0])?.triggerPattern).toBeUndefined();
    expect(principles.find((principle) => principle.principleId === pids[1])?.triggerPattern).toBe('kw:database-migration');
    expect(warnings.some((warning) => warning.startsWith('trigger_pattern_lookup_unavailable:'))).toBe(false);
    const result = await buildActivePrinciplePromptContext({
      workspaceDir,
      promptBudget: { ...resolvePromptBudget(), budgetChars: 10_000 },
      sessionSelection: {
        backend: 'local_lexical',
        sessionId: 'sess-invalid-pattern',
        turnId: 'turn-1',
        currentInstruction: 'database-migration',
      },
    });
    expect(result.principleIds).toEqual([pids[1]]);
  });

  it('fail-opens with trigger_pattern_lookup_unavailable warning and falls back to applicability when principles table is missing', async () => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivationSet(workspaceDir, [
      { statement: 'First directive alpha.', approved: true },
      { statement: 'Second directive beta.', approved: true },
    ]);
    // Ensure art-1 applicability does not share words with art-2's "Trigger scenario 2",
    // then drop `principles` table so lookup fails open and falls back to applicability.
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    try {
      conn.getDb().prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?').run(
        JSON.stringify({
          principleDraft: {
            title: 'Rule 1',
            statement: 'First directive alpha.',
            applicability: ['unrelated database task'],
          },
        }),
        'art-1',
      );
      conn.getDb().exec('DROP TABLE IF EXISTS principles;');
    } finally {
      conn.close();
    }
    const result = await buildActivePrinciplePromptContext({
      workspaceDir,
      promptBudget: { ...resolvePromptBudget(), budgetChars: 10_000 },
      sessionSelection: {
        backend: 'local_lexical',
        sessionId: 'sess-no-principles-table',
        turnId: 'turn-1',
        currentInstruction: 'Please handle Trigger scenario 2 now',
      },
    });

    expect(
      result.warnings.some((w) => w.startsWith('trigger_pattern_lookup_unavailable:')),
    ).toBe(true);
    expect(result.tieredSelection?.scorerBackend).toBe('local_lexical');
    expect(result.principleIds).toEqual([pids[1]!]);
    expect(result.injectedExpectations?.map((e) => e.activationId)).toEqual(['act-2']);
  });

  it('keeps Native additionalContext byte-identical when disabled vs default lacking trusted input', async () => {
    const wsUnconfigured = makeTempWorkspace();
    const wsDisabled = makeTempWorkspace();
    await seedActivations(wsUnconfigured, 6);
    await seedActivations(wsDisabled, 6);

    writeConfigWithSessionSelection(wsDisabled, {
      enabled: false,
      backend: 'local_lexical',
    });

    const baselineObserved: ActivePrinciplePromptResult[] = [];
    const disabledObserved: ActivePrinciplePromptResult[] = [];

    const event = (workspaceDir: string): HostEvent => ({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-disabled-check',
        turnId: 'turn-1',
        modelContext: { contextTokenBudget: 40_000, contextWindowSource: 'model' },
      },
    });

    await createProductionHostRuntime({
      hostKind: 'codex',
      beforePromptBuild: captureInto(baselineObserved),
    }).dispatch(event(wsUnconfigured));

    await createProductionHostRuntime({
      hostKind: 'codex',
      beforePromptBuild: captureInto(disabledObserved),
    }).dispatch(event(wsDisabled));

    expect(disabledObserved[0]!.tieredSelection).toBeUndefined();
    expect(baselineObserved[0]!.tieredSelection).toBeUndefined();
    expect(disabledObserved[0]!.additionalContext).toBe(baselineObserved[0]!.additionalContext);
    expect(disabledObserved[0]!.activationIds).toEqual(baselineObserved[0]!.activationIds);
  });

  it.each([
    { label: 'no scorer or model', config: {} },
    { label: 'Decisions endpoint missing', config: { backend: 'decisions' as const, model: 'test-model', apiKeyEnv: TEST_API_KEY_ENV } },
    { label: 'Decisions key name missing', config: { backend: 'decisions' as const, model: 'test-model', endpoint: 'https://example.invalid/decisions' } },
  ])('honors alwaysOnPrincipleIds with $label', async ({ config }) => {
    const workspaceDir = makeTempWorkspace();
    const pids = await seedActivations(workspaceDir, 6);
    const pinnedPid = pids[5]!;

    writeConfigWithSessionSelection(workspaceDir, {
      ...config,
      alwaysOnPrincipleIds: [pinnedPid],
    });

    const observed: ActivePrinciplePromptResult[] = [];
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      beforePromptBuild: captureInto(observed),
    });

    // Tight budget that only fits 2 principles so the 6th principle would be dropped without always-on protection.
    await runtime.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:before_prompt_build',
      rawPayload: {},
      context: {
        workspaceDir,
        sessionId: 'sess-always-on-only',
        turnId: 'turn-1',
        promptContent: 'run a task',
        modelContext: { contextTokenBudget: 400, contextWindowSource: 'model' },
      },
    });

    expect(observed).toHaveLength(1);
    expect(observed[0]!.tieredSelection?.refreshReason).toBe('always_on_only');
    expect(observed[0]!.principleIds).toContain(pinnedPid);
  });
});
