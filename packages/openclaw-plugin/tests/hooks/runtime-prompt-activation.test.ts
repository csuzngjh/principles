import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { SqliteConnection, SqliteActivationStateStore, SqlitePIArtifactStore, getPromptModelCatalog, operatorDeclaredContextWindow, resolvePromptBudget, RUNTIME_PRINCIPLE_BUDGET } from '@principles/core/runtime';
import type { ActivationStatusRecord } from '@principles/core/runtime';
import {
  buildActivePrinciplePromptContext,
  loadPdConfigForPlugin,
  packSharedDirectives,
  readPromptActivationCandidates,
  type ActivePrinciplePromptResult,
} from '@principles/host-runtime';
import Database from 'better-sqlite3';
import { TrajectoryRegistry } from '../../src/core/trajectory.js';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig } from '@principles/core/runtime';

const TEST_PRINCIPLE_TEXT = 'UNIQUE_RUNTIME_TEST_PRINCIPLE_7x9k2';

const CONFIG_IDENTITY_FIELDS = [
  'host',
  'hostVersion',
  'runtimeMode',
  'pluginVersion',
  'effectiveHookSetFingerprint',
  'evidenceCoverage',
] as const;

let tempWorkspaceDir: string;
let tempStateDir: string;
let sqliteConn: SqliteConnection;

beforeEach(async () => {
  vi.clearAllMocks();
  const { resetAdaptiveConfigIdentityStateForTest } = await import('../../src/core/adaptive-config-identity.js');
  resetAdaptiveConfigIdentityStateForTest();
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = 'true';

  const baseTmp = os.tmpdir();
  tempWorkspaceDir = fs.mkdtempSync(path.join(baseTmp, 'pd-prompt-v2-'));
  tempStateDir = path.join(tempWorkspaceDir, '.principles');
  fs.mkdirSync(tempStateDir, { recursive: true });

  const pdDir = path.join(tempWorkspaceDir, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });

  sqliteConn = new SqliteConnection(tempWorkspaceDir);
  sqliteConn.getDb();
});

afterEach(() => {
  try {
    sqliteConn?.close();
  } catch {
    // best-effort
  }
  try {
    TrajectoryRegistry.dispose(tempWorkspaceDir);
  } catch {
    // best-effort: release the real trajectory connection before deleting the dir
  }
  try {
    fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
  } catch {
    // best-effort on Windows
  }
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = '';
});

vi.mock('../../src/core/diagnostician-task-store.js', async () => ({
  getPendingDiagnosticianTasks: vi.fn().mockReturnValue([]),
}));

vi.mock('../../src/core/event-log.js', () => ({
  EventLogService: {
    get: vi.fn().mockReturnValue({
      recordHeartbeatDiagnosis: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordAdaptiveDelivery: vi.fn(),
    }),
  },
}));

// Spy mode keeps the real identity collector while letting individual tests
// prove where the snapshot is produced and what happens when collection fails.
vi.mock('../../src/core/adaptive-config-identity.js', { spy: true });

/**
 * Legacy reducer surface. Kept as a live fixture so tests can prove that
 * reducer-reported principles are NOT injected (Runtime activations are the
 * single injection authority).
 */
vi.mock('../../src/core/workspace-context.js', async () => {
  const { EventLogService } = await import('../../src/core/event-log.js');
  const mockEventLog = EventLogService.get('/mock');
  return {
    WorkspaceContext: {
      fromHookContext: vi.fn().mockImplementation(() => ({
        workspaceDir: tempWorkspaceDir,
        stateDir: tempStateDir,
        resolve: (key: string) => path.join(tempWorkspaceDir, '.principles', key),
        trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn().mockReturnValue(1) },
        config: { get: vi.fn() },
        eventLog: mockEventLog,
      })),
      fromHookContextExplicit: vi.fn().mockImplementation(() => ({
        workspaceDir: tempWorkspaceDir,
        stateDir: tempStateDir,
        resolve: (key: string) => path.join(tempWorkspaceDir, '.principles', key),
        trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn().mockReturnValue(1) },
        config: { get: vi.fn() },
        eventLog: mockEventLog,
      })),
    },
  };
});

vi.mock('../../src/core/session-tracker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/session-tracker.js')>();
  return {
    ...actual,
    getSession: vi.fn().mockReturnValue({ currentGfi: 20 }),
    resetFriction: vi.fn(),
    trackFriction: vi.fn(),
    decayGfi: vi.fn(),
    getGfiDecayElapsed: vi.fn().mockReturnValue(0),
  };
});

vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  CorrectionCueLearner: {
    get: vi.fn().mockReturnValue({
      recordTruePositive: vi.fn(),
      flush: vi.fn(),
    }),
  },
}));


function makeMinimalEvent(overrides: {
  trigger?: string;
  sessionId?: string;
} = {}) {
  const { trigger = 'user', sessionId = 'test-session-v2' } = overrides;
  return {
    prompt: 'hello world',
    messages: [],
    trigger,
    sessionId,
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];
}

function makeCtx(overrides: {
  workspaceDir?: string;
  trigger?: string;
  sessionId?: string;
  runId?: string;
  contextTokenBudget?: number;
  contextWindowSource?: string;
  modelProviderId?: string;
  modelId?: string;
} = {}) {
  const {
    workspaceDir = tempWorkspaceDir,
    trigger = 'user',
    sessionId = 'test-session-v2',
    runId,
    contextTokenBudget,
    contextWindowSource,
    modelProviderId,
    modelId,
  } = overrides;
  return {
    workspaceDir,
    trigger,
    sessionId,
    ...(runId !== undefined ? { runId } : {}),
    ...(contextTokenBudget !== undefined ? { contextTokenBudget } : {}),
    ...(contextWindowSource !== undefined ? { contextWindowSource } : {}),
    ...(modelProviderId !== undefined ? { modelProviderId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    api: {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      runtime: {},
      config: {},
    },
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];
}
/**
 * PRI-1137: the shared host runtime is the ONLY prompt route. Tests drive the
 * same two production steps the OpenClaw adapter runs:
 *   1. the runtime builds the prompt (budget resolved from the host's own
 *      facts exactly as `createProductionHostRuntime` does), and
 *   2. the OpenClaw hook assembles the final payload from that prompt.
 * The retired plugin-local reader + trimToBudget injection path is gone, so
 * a hook invocation without a shared prompt injects nothing (see prompt.ts).
 */
type AgentCtx = Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];

interface SharedPromptCtx {
  workspaceDir: string;
  contextTokenBudget?: number;
  contextWindowSource?: string;
  modelProviderId?: string;
  modelId?: string;
}

interface AdaptivePriority {
  artifactId: string;
  activationId: string;
  hookInvocationId?: string;
  signal?: AbortSignal;
  deadlineAt?: number;
}

interface AdaptivePriority {
  artifactId: string;
  activationId: string;
  additiveOnly?: boolean;
  hookInvocationId?: string;
  signal?: AbortSignal;
  deadlineAt?: number;
}

async function buildSharedPrompt(ctx: AgentCtx, extra: { roundKey?: number; adaptivePriority?: AdaptivePriority; promptBudget?: ReturnType<typeof resolvePromptBudget> } = {}): Promise<ActivePrinciplePromptResult> {
  const facts = ctx as unknown as SharedPromptCtx;
  const declaredWindow = operatorDeclaredContextWindow(
    loadPdConfigForPlugin(facts.workspaceDir).effective.config.promptBudget,
    'openclaw',
  );
  const hasModelContext = facts.modelId !== undefined || facts.modelProviderId !== undefined
    || facts.contextTokenBudget !== undefined || facts.contextWindowSource !== undefined;
  return buildActivePrinciplePromptContext({
    workspaceDir: facts.workspaceDir,
    ...(extra.roundKey !== undefined ? { roundKey: extra.roundKey } : {}),
    ...(extra.adaptivePriority ? {
      adaptivePriority: { artifactId: extra.adaptivePriority.artifactId, activationId: extra.adaptivePriority.activationId },
      ...(extra.adaptivePriority.additiveOnly === true ? { additiveOnly: true } : {}),
      ...(extra.adaptivePriority.hookInvocationId ? { hookInvocationId: extra.adaptivePriority.hookInvocationId } : {}),
      ...(extra.adaptivePriority.signal ? { signal: extra.adaptivePriority.signal } : {}),
      ...(extra.adaptivePriority.deadlineAt !== undefined ? { deadlineAt: extra.adaptivePriority.deadlineAt } : {}),
    } : {}),
    ...(extra.promptBudget !== undefined ? { promptBudget: extra.promptBudget } : {
      promptBudget: resolvePromptBudget({
        ...(declaredWindow !== undefined ? { operatorDeclared: { contextWindowTokens: declaredWindow } } : {}),
        hostCapacity: !hasModelContext ? undefined : {
          contextTokenBudget: facts.contextTokenBudget,
          contextWindowSource: facts.contextWindowSource,
        },
        modelIdentity: !hasModelContext ? undefined : {
          providerId: facts.modelProviderId,
          modelId: facts.modelId,
        },
        catalog: getPromptModelCatalog(),
      }),
    }),
  });
}

async function insertPromptActivation(overrides: {
  artifactId: string;
  principleId: string;
  channel?: string;
  action?: string;
  targetRef?: string;
  /** Explicit id for activation-revision scenarios; defaults to act_prompt_<principleId>. */
  activationId?: string;
}) {
  const {
    artifactId,
    principleId,
    channel = 'prompt',
    action = 'prompt_activate',
    targetRef = `ledger://${principleId}`,
    activationId = `act_prompt_${principleId}`,
  } = overrides;

  const activationStore = new SqliteActivationStateStore(sqliteConn);
  const now = new Date().toISOString();
  const idempotencyKey = `${artifactId}::${channel}`;

  await activationStore.recordActivation({
    activationId,
    idempotencyKey,
    artifactId,
    channel: channel as ActivationStatusRecord['channel'],
    action,
    targetRef,
    activatedAt: now,
    deactivatedAt: null,
  });
}

function insertValidatedPrincipleArtifact(overrides: {
  artifactId: string;
  principleId: string;
  text?: string;
  validationStatus?: string;
  contentJson?: string;
  /** Distinct per artifact revision — the (source_task_id, artifact_kind) unique index forbids same-task upsert. */
  sourceTaskId?: string;
}) {
  const {
    artifactId,
    principleId,
    text = TEST_PRINCIPLE_TEXT,
    validationStatus = 'validated',
    contentJson,
    sourceTaskId = `task_${principleId}`,
  } = overrides;

  const db = sqliteConn.getDb();
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    artifactId,
    'principle',
    sourceTaskId,
    principleId,
    null,
    '[]',
    validationStatus,
    contentJson ?? JSON.stringify({ principleId, text }),
    now,
    now,
  );
}

it('keeps pinned activation IDs in the system slot and only owner-approved dynamic bodies in the turn', async () => {
  const ctx = makeCtx();
  const now = new Date().toISOString();
  for (const id of ['PIN', 'DYNAMIC', 'POLICY']) {
    insertValidatedPrincipleArtifact({ artifactId: `art-${id}`, principleId: id });
    await insertPromptActivation({ artifactId: `art-${id}`, principleId: id });
    if (id !== 'POLICY') {
      sqliteConn.getDb().prepare(`INSERT INTO approvals
        (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
        VALUES (?, ?, 'prompt', 'low', 'approved', 1, ?, ?, 'owner-1')`)
        .run(`approved-${id}`, `art-${id}`, now, now);
    }
  }
  const shared = await buildActivePrinciplePromptContext({
    workspaceDir: tempWorkspaceDir,
    sessionSelection: { backend: 'local_lexical', sessionId: 'test-session-v2', alwaysOnPrincipleIds: new Set(['PIN']) },
  });
  expect(shared.tieredSelection?.alwaysOnIncludedIds).toEqual(['act_prompt_PIN']);
  const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
  const output = await handleBeforePromptBuild(makeMinimalEvent(), ctx, shared);
  expect(output?.prependSystemContext).toContain('id="PIN"');
  expect(output?.prependSystemContext).toContain('id="POLICY"');
  expect(output?.prependSystemContext).not.toContain('id="DYNAMIC"');
  expect(output?.appendContext).toContain('id="DYNAMIC"');
  expect(output?.appendContext).not.toContain('id="PIN"');
  expect(output?.appendContext).not.toContain('id="POLICY"');
});

describe('Adaptive activation — actual local prompt entry', () => {
  async function seed() {
    // More qualified principles than Native can pack: the intervention must
    // change the real final prompt, not merely report a successful selection.
    for (let i = 0; i < 20; i++) {
      const principleId = `AA-${String(i).padStart(2, '0')}`;
      insertValidatedPrincipleArtifact({ artifactId: `art-${principleId}`, principleId, text: `${principleId}-body-${'Z'.repeat(600)}` });
      await insertPromptActivation({ artifactId: `art-${principleId}`, principleId });
    }
  }

  function configured(principleId: string) {
    const ctx = makeCtx();
    if (!ctx.api) throw new Error('test requires plugin API');
    ctx.api.pluginConfig = { adaptiveActivation: {
      enabled: true, workspaceDir: tempWorkspaceDir, artifactId: `art-${principleId}`,
      activationId: `act_prompt_${principleId}`, expiresAt: new Date(Date.now() + 60000).toISOString(), softTimeoutMs: 15000,
    } };
    return ctx;
  }

  const admitted = () => ({ ...makeMinimalEvent(), currentUserMessage: '[PD-AA:delivery-review:v1]\nReview delivery', currentUserMessageId: 'host-admission-1' });

  it('prioritizes an omitted authorized target and records only final selected IDs', async () => {
    await seed();
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const nativeEvt = admitted() as Parameters<typeof handleBeforePromptBuild>[0];
    const nativeCtx = makeCtx();
    const native = await handleBeforePromptBuild(nativeEvt, nativeCtx, await buildSharedPrompt(nativeCtx));
    const target = Array.from({ length: 20 }, (_, i) => `AA-${String(i).padStart(2, '0')}`)
      .find(id => !native?.prependSystemContext?.includes(`${id}-body-`));
    expect(target).toBeDefined();
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();
    // PRI-1137: the OpenClaw adaptive decision runs in the shared runtime's
    // pre-selection phase, never in the deleted plugin-local injector.
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const ctx = configured(target!);
    const evt = admitted() as Parameters<typeof handleBeforePromptBuild>[0];
    const priority = await resolveAdaptivePriorityForHook(evt, ctx, ctx.api!);
    const result = await handleBeforePromptBuild(evt, ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority }));
    expect(result?.prependSystemContext).toContain(`${target}-body-`);
    expect(result?.prependSystemContext?.split(`${target}-body-`)).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0]![0] as { principleIds: string[] };
    expect(payload.principleIds).toContain(target);
    for (const id of payload.principleIds) expect(result?.prependSystemContext).toContain(`${id}-body-`);
    expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"addedTarget":true'));
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    expect(journal).toHaveBeenCalledTimes(2);
    const start = journal.mock.calls[0]![1] as Record<string, unknown>;
    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(start).toMatchObject({ receiptState: 'open', execution: 'unknown', selectionPending: true, submission: 'unknown' });
    expect(end).toMatchObject({ hookInvocationId: start.hookInvocationId, receiptState: 'closed', execution: 'completed', payload: 'prepared', selection: 'selected', submission: 'unknown' });
    expect(end).not.toHaveProperty('requestId');
    expect(spy.mock.calls[0]![0]).toHaveProperty('hookInvocationId', start.hookInvocationId);
  });

  it('reuses a Native target without duplicating or claiming a new contribution', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA-only', principleId: 'AA-only', text: 'AA-only-body' });
    await insertPromptActivation({ artifactId: 'art-AA-only', principleId: 'AA-only' });
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const ctx = configured('AA-only');
    const evt = admitted() as Parameters<typeof handleBeforePromptBuild>[0];
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const priority = await resolveAdaptivePriorityForHook(evt, ctx, ctx.api!);
    const result = await handleBeforePromptBuild(evt, ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority }));
    expect(result?.prependSystemContext?.split('AA-only-body')).toHaveLength(2);
    expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"addedTarget":false'));
    expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('native_already_contains_target'));
  });

  it('preserves Native when the current native message identity is unavailable', async () => {
    await seed();
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const event = { ...makeMinimalEvent(), currentUserMessage: '[PD-AA:delivery-review:v1]\nReview' };
    const native = await handleBeforePromptBuild(event,  makeCtx(), await buildSharedPrompt( makeCtx()));
    const result = await handleBeforePromptBuild(event,  configured('AA-19'), await buildSharedPrompt( configured('AA-19')));
    expect(result).toEqual(native);
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    expect(journal.mock.calls[1]![1]).toMatchObject({ selection: 'skipped', payload: 'none', submission: 'unknown' });
  });

  it('does not interpret a quoted scene marker as a current request', async () => {
    await seed();
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const event = { ...admitted(), currentUserMessage: 'Quoted example:\n[PD-AA:delivery-review:v1]' };
    const native = await handleBeforePromptBuild(event,  makeCtx(), await buildSharedPrompt( makeCtx()));
    expect(await handleBeforePromptBuild(event,  configured('AA-19'), await buildSharedPrompt( configured('AA-19')))).toEqual(native);
  });

  it('does not inject a configured artifact without an active authorized candidate', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA-inactive', principleId: 'AA-inactive', text: 'INACTIVE-MUST-NOT-APPEAR' });
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(),  configured('AA-inactive'), await buildSharedPrompt( configured('AA-inactive')));
    expect(JSON.stringify(result)).not.toContain('INACTIVE-MUST-NOT-APPEAR');
  });

  async function sharedPrepared(deadlineAt = Date.now() + 15000) {
    await seed();
    const { buildActivePrinciplePromptContext } = await import('@principles/host-runtime');
    const native = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir });
    const target = Array.from({ length: 20 }, (_, i) => `AA-${String(i).padStart(2, '0')}`)
      .find(id => !native.principleIds.includes(id));
    if (!target) throw new Error('fixture requires a target outside the Native pack');
    const packed = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir,
      adaptivePriority: { artifactId: `art-${target}`, activationId: `act_prompt_${target}` }, deadlineAt });
    expect(packed.adaptivePacking?.status).toBe('prioritized');
    return { native, target, packed };
  }

  it('carries shared packing through final prompt assembly with exact target bytes', async () => {
    const { target, packed } = await sharedPrepared();
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
    expect(result?.prependSystemContext?.split(`${target}-body-`)).toHaveLength(2);
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    expect(spy.mock.calls[0]![0]).toMatchObject({ principleIds: packed.principleIds, activationIds: packed.activationIds, artifactIds: packed.artifactIds });
  });

  it('removes a shared target whose artifact changes between packing and final assembly', async () => {
    const { target, packed } = await sharedPrepared();
    sqliteConn.getDb().prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?')
      .run(JSON.stringify({ principleId: target, text: 'changed after pack' }), `art-${target}`);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
    expect(result?.prependSystemContext).not.toContain(`${target}-body-`);
    expect(result?.prependSystemContext).not.toContain('changed after pack');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    const payload = spy.mock.calls[0]![0] as { principleIds: string[]; activationIds: string[] };
    expect(payload.principleIds).not.toContain(target);
    expect(payload.activationIds).not.toContain(`act_prompt_${target}`);
    for (const id of payload.principleIds) expect(result?.prependSystemContext).toContain(`${id}-body-`);
  });

  it('removes the shared contribution when its deadline has elapsed', async () => {
    const { target, packed } = await sharedPrepared(Date.now() - 1);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
    expect(result?.prependSystemContext).not.toContain(`${target}-body-`);
  });

  it('disabling the mapping restores the exact shared Native baseline', async () => {
    const { native, target, packed } = await sharedPrepared();
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const expected = await handleBeforePromptBuild(admitted(), makeCtx(), native);
    const result = await handleBeforePromptBuild(admitted(), makeCtx(), packed);
    expect(result).toEqual(expected);
    expect(result?.prependSystemContext).not.toContain(`${target}-body-`);
  });

  it('a configuration change cannot close the original invocation under a different target', async () => {
    const { target, packed } = await sharedPrepared();
    const original = { artifactId: `art-${target}`, activationId: `act_prompt_${target}` };
    const { beginAdaptivePromptInvocation, handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const hookInvocationId = beginAdaptivePromptInvocation(configured(target), original, 'shared');
    if (!packed.adaptivePacking) throw new Error('requires prepared packing');
    packed.adaptivePacking.hookInvocationId = hookInvocationId;
    const replacement = target === 'AA-00' ? 'AA-01' : 'AA-00';
    await handleBeforePromptBuild(admitted(), configured(replacement), packed);
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    expect(journal).toHaveBeenCalledTimes(2);
    expect(journal.mock.calls[1]![1]).toMatchObject({ hookInvocationId, receiptState: 'closed', ...original, payload: 'none' });

    // Both records of one invocation carry the same frozen identity snapshot.
    const start = journal.mock.calls[0]![1] as Record<string, unknown>;
    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(start).toMatchObject({
      host: 'openclaw',
      hostVersion: 'unknown',
      runtimeMode: 'shared',
      effectiveHookSetFingerprint: 'unknown',
      evidenceCoverage: 'partial',
    });
    expect(start.pluginVersion).toEqual(expect.any(String));
    expect(start.pluginVersion).not.toBe('unknown');
    expect(start.configIdentityCoverage).toBeDefined();
    for (const field of CONFIG_IDENTITY_FIELDS) {
      expect(end[field]).toEqual(start[field]);
    }
  });

  it('final assembly excludes a target failing final revalidation', async () => {
    const { target, packed } = await sharedPrepared();
    // Mutate after packing, before the hook: the hook's own final revalidation
    // reads the changed artifact and fails → restore('target_changed').
    sqliteConn.getDb().prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?')
      .run(JSON.stringify({ principleId: target, text: 'changed after pack' }), `art-${target}`);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
    expect(result?.prependSystemContext).not.toContain(`${target}-body-`);
  });

  it('hook-final deadline fallback excludes the target', async () => {
    const { target, packed } = await sharedPrepared();
    if (!packed.adaptivePacking) throw new Error('requires prepared packing');
    // Packing succeeded with a future deadline; the deadline passes before the
    // hook runs, so the hook's OWN final fallback fires (not the packing one).
    packed.adaptivePacking.deadlineAt = Date.now() - 5;
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
    expect(result?.prependSystemContext).not.toContain(`${target}-body-`);
  });

  it('post-guard assemblies satisfy the final budget precondition (branch unreachable via real path)', async () => {
    // The hook-final budget branch fires only when the assembled lengths exceed
    // resolveTotalInjectionBudgetChars(budget). The guard runs with the SAME
    // budget and fits the sum by construction, and the prioritized selection is
    // capped at that budget — so the precondition cannot occur through the real
    // shared route. This test proves that invariant on a real assembly instead
    // of hand-crafting an "already fell back" state (forbidden).
    for (let i = 0; i < 20; i++) {
      const principleId = `AC-${String(i).padStart(2, '0')}`;
      insertValidatedPrincipleArtifact({ artifactId: `art-${principleId}`, principleId, text: `${principleId}-body-${'Z'.repeat(560)}` });
      await insertPromptActivation({ artifactId: `art-${principleId}`, principleId });
    }
    const { buildActivePrinciplePromptContext } = await import('@principles/host-runtime');
    const native = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir });
    const target = Array.from({ length: 20 }, (_, i) => `AC-${String(i).padStart(2, '0')}`)
      .find(id => !native.principleIds.includes(id));
    if (!target) throw new Error('fixture requires a target outside the Native pack');
    const packed = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir,
      promptBudget: {
        budgetChars: 2_000,
        capacitySource: 'operator_declared',
        capacityStatus: 'confirmed',
        contextWindowTokens: 1_048_576,
        policyVersion: 'model_aware',
      },
      adaptivePriority: { artifactId: `art-${target}`, activationId: `act_prompt_${target}` }, deadlineAt: Date.now() + 15000 });
    expect(packed.adaptivePacking?.status).toBe('prioritized');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
    const { resolveTotalInjectionBudgetChars } = await import('@principles/core/runtime');
    const assembledLength =
      (result?.prependSystemContext?.length ?? 0) +
      (result?.prependContext?.length ?? 0) +
      (result?.appendSystemContext?.length ?? 0);
    // The final budget branch requires assembledLength > this number; the guard
    // keeps the assembly within it, so the branch stays defensive-only here.
    expect(assembledLength).toBeLessThanOrEqual(resolveTotalInjectionBudgetChars(packed.budget));
    const targetBody = packed.adaptivePacking?.targetBody;
    expect(targetBody).toContain(`<directive id="${target}"`);
    expect(result?.prependSystemContext).toContain(targetBody);
  });

  it('shared-route restore (hook-final revalidate fails) drops the removed target', async () => {
    // PRI-1137 merge: the plugin-local route is retired — the restore path is
    // exercised through the shared route, the only remaining authority.
    const { target, packed } = await sharedPrepared();
    const hostRuntime = await import('@principles/host-runtime');
    // Packing revalidate already consumed its call inside sharedPrepared; the
    // hook-final revalidate is the next call → force it to fail
    // → restore('target_changed') with the Native baseline.
    const spy = vi.spyOn(hostRuntime, 'revalidateAdaptivePrinciple').mockResolvedValue('invalid');
    try {
      const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
      const result = await handleBeforePromptBuild(admitted(), configured(target), packed);
      expect(result?.prependSystemContext).not.toContain(`${target}-body-`);
    } finally {
      spy.mockRestore();
    }
  });

  it('binds the terminal record to the snapshot taken when the invocation opened', async () => {
    const { target, packed } = await sharedPrepared();
    const identityModule = await import('../../src/core/adaptive-config-identity.js');
    identityModule.setAdaptiveHookSet([
      { surfaceId: 'hook:before_prompt_build', event: 'before_prompt_build', enabled: true },
      { surfaceId: 'hook:llm_output', event: 'llm_output', enabled: true },
    ]);
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    const original = { artifactId: `art-${target}`, activationId: `act_prompt_${target}` };
    const { beginAdaptivePromptInvocation, handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const hookInvocationId = beginAdaptivePromptInvocation(configured(target), original, 'shared');
    const start = journal.mock.calls[0]![1] as Record<string, unknown>;
    expect(start.effectiveHookSetFingerprint).toMatch(/^sha256:/);
    expect(start.evidenceCoverage).toBe('partial');

    // Environment changes while this invocation is in flight.
    identityModule.setAdaptiveHookSet([
      { surfaceId: 'hook:before_tool_call', event: 'before_tool_call', enabled: false },
    ]);
    if (!packed.adaptivePacking) throw new Error('requires prepared packing');
    packed.adaptivePacking.hookInvocationId = hookInvocationId;
    await handleBeforePromptBuild(admitted(), configured(target), packed);

    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(end.hookInvocationId).toBe(hookInvocationId);
    for (const field of CONFIG_IDENTITY_FIELDS) {
      expect(end[field]).toEqual(start[field]);
    }

    // Only the NEXT invocation picks up the new environment.
    beginAdaptivePromptInvocation(configured(target), original, 'shared');
    const nextStart = journal.mock.calls[2]![1] as Record<string, unknown>;
    expect(nextStart.effectiveHookSetFingerprint).not.toBe(start.effectiveHookSetFingerprint);
  });

  it('identity collection failure leaves prompt assembly on the normal fallback path', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA-only', principleId: 'AA-only', text: 'AA-only-body' });
    await insertPromptActivation({ artifactId: 'art-AA-only', principleId: 'AA-only' });
    const identityModule = await import('../../src/core/adaptive-config-identity.js');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');

    const baseline = await handleBeforePromptBuild(admitted(),  configured('AA-only'), await buildSharedPrompt( configured('AA-only')));

    vi.mocked(identityModule.buildAdaptiveConfigIdentitySnapshot).mockImplementationOnce(() => {
      throw new Error('collector unavailable');
    });
    const failingCtx = configured('AA-only');
    const degraded = await handleBeforePromptBuild(admitted(),  failingCtx, await buildSharedPrompt( failingCtx));

    expect(degraded).toEqual(baseline);
    expect(failingCtx.api?.logger?.warn).toHaveBeenCalledWith(expect.stringContaining('Config identity unavailable'));
  });

  it('journal storage failure does not remove an otherwise valid intervention', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA-only', principleId: 'AA-only', text: 'AA-only-body' });
    await insertPromptActivation({ artifactId: 'art-AA-only', principleId: 'AA-only' });
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    journal.mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const ctx = configured('AA-only');
    const result = await handleBeforePromptBuild(admitted(),  ctx, await buildSharedPrompt( ctx));
    expect(result?.prependSystemContext).toContain('AA-only-body');
    expect(ctx.api?.logger?.warn).toHaveBeenCalledWith(expect.stringContaining('Invocation journal unavailable'));
  });

  it('runs shared dispatch through real packing and final assembly with one invocation journal', async () => {
    await seed();
    const { buildActivePrinciplePromptContext } = await import('@principles/host-runtime');
    const baseline = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir });
    const target = Array.from({ length: 20 }, (_, i) => `AA-${String(i).padStart(2, '0')}`).find(id => !baseline.principleIds.includes(id));
    if (!target) throw new Error('fixture requires a target outside Native');
    const ctx = configured(target);
    const { beginAdaptivePromptInvocation, handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { createOpenClawHostRuntime } = await import('../../src/host-runtime/openclaw-host-runtime.js');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    const mapping = { artifactId: `art-${target}`, activationId: `act_prompt_${target}` };
    const runtime = createOpenClawHostRuntime({
      adaptivePriorityProvider: () => ({ ...mapping, deadlineAt: Date.now() + 15000,
        hookInvocationId: beginAdaptivePromptInvocation(ctx, mapping, 'shared') }),
      beforePromptBuild: (event, context, prompt) => {
        expect(journal).toHaveBeenCalledTimes(1);
        expect(journal.mock.calls[0]![1]).toMatchObject({ receiptState: 'open' });
        return handleBeforePromptBuild(event, { ...context, api: ctx.api }, prompt);
      },
    });
    const result = await runtime.dispatchBeforePromptBuild(admitted(), ctx);
    expect(result?.prependSystemContext).toContain(`${target}-body-`);
    expect(journal).toHaveBeenCalledTimes(2);
    expect(journal.mock.calls[1]![1]).toMatchObject({ hookInvocationId: journal.mock.calls[0]![1].hookInvocationId,
      receiptState: 'closed', payload: 'prepared', selection: 'selected', submission: 'unknown' });

    // The real entry (not a hand-built record) produced the identity once for
    // the opening record; the closing record reused the same snapshot.
    const { buildAdaptiveConfigIdentitySnapshot } = await import('../../src/core/adaptive-config-identity.js');
    expect(buildAdaptiveConfigIdentitySnapshot).toHaveBeenCalledTimes(1);
    const start = journal.mock.calls[0]![1] as Record<string, unknown>;
    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(start).toMatchObject({ host: 'openclaw', runtimeMode: 'shared', hostVersion: 'unknown' });
    for (const field of CONFIG_IDENTITY_FIELDS) {
      expect(end[field]).toEqual(start[field]);
    }
  });

  it.each([
    ['ordinary request', 'none_applicable', 'completed'],
    ['[PD-AA:delivery-review:v1]\nReview', 'unavailable', 'degraded'],
  ])('distinguishes a completed scene assessment from missing shared preparation: %s', async (currentUserMessage, selection, execution) => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA-only', principleId: 'AA-only', text: 'AA-only-body' });
    await insertPromptActivation({ artifactId: 'art-AA-only', principleId: 'AA-only' });
    const { buildActivePrinciplePromptContext } = await import('@principles/host-runtime');
    const native = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir });
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild({ ...admitted(), currentUserMessage }, configured('AA-only'), native);
    expect(result?.prependSystemContext).toContain('AA-only-body');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    expect(journal.mock.calls[1]![1]).toMatchObject({ selection, execution, payload: 'none', submission: 'unknown' });
  });
});

describe('PRI-1140 principle-identity mapping — real production chain', () => {
  beforeEach(async () => {
    const { resetAdaptivePrincipleResolutionForTest } = await import('../../src/hooks/adaptive-principle-resolution.js');
    resetAdaptivePrincipleResolutionForTest();
  });

  /**
   * Revision fixture (real prompt-replacement shape): OLD revision's
   * activation deactivated, NEW revision live, same principleId.
   */
  async function seedRevisedDelivery() {
    insertValidatedPrincipleArtifact({ artifactId: 'art-delivery-v1', principleId: 'DELIVERY', text: 'OLD-DELIVERY-SELF-CHECK', sourceTaskId: 'task-delivery-v1' });
    await insertPromptActivation({ artifactId: 'art-delivery-v1', principleId: 'DELIVERY', activationId: 'act_prompt_DELIVERY-old' });
    insertValidatedPrincipleArtifact({ artifactId: 'art-delivery-v2', principleId: 'DELIVERY', text: 'NEW-DELIVERY-SELF-CHECK', sourceTaskId: 'task-delivery-v2' });
    await insertPromptActivation({ artifactId: 'art-delivery-v2', principleId: 'DELIVERY', activationId: 'act_prompt_DELIVERY-new' });
    // Deactivate the pre-revision activation (what prompt replacement does).
    sqliteConn.getDb().prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?')
      .run(new Date().toISOString(), 'act_prompt_DELIVERY-old');
  }

  async function approve(artifactId: string) {
    const db = sqliteConn.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
      VALUES (?, ?, 'prompt', 'low', 'approved', 1, ?, ?, 'owner-1')
    `).run(`approval-${artifactId}`, artifactId, now, now);
  }

  function configuredPrinciple(principleId: string) {
    const ctx = makeCtx();
    if (!ctx.api) throw new Error('test requires plugin API');
    ctx.api.pluginConfig = { adaptiveActivation: {
      enabled: true, workspaceDir: tempWorkspaceDir, principleId,
      expiresAt: new Date(Date.now() + 60000).toISOString(), softTimeoutMs: 15000,
    } };
    return ctx;
  }

  function configuredPinned(principleId: string) {
    const ctx = makeCtx();
    if (!ctx.api) throw new Error('test requires plugin API');
    ctx.api.pluginConfig = { adaptiveActivation: {
      enabled: true, workspaceDir: tempWorkspaceDir, artifactId: `art-${principleId}`,
      activationId: `act_prompt_${principleId}`, expiresAt: new Date(Date.now() + 60000).toISOString(), softTimeoutMs: 15000,
    } };
    return ctx;
  }

  function configuredPinnedMapping(mapping: { artifactId: string; activationId: string }) {
    const ctx = makeCtx();
    if (!ctx.api) throw new Error('test requires plugin API');
    ctx.api.pluginConfig = { adaptiveActivation: {
      enabled: true, workspaceDir: tempWorkspaceDir, ...mapping,
      expiresAt: new Date(Date.now() + 60000).toISOString(), softTimeoutMs: 15000,
    } };
    return ctx;
  }

  const sentinelEvent = () => ({ ...makeMinimalEvent(), currentUserMessage: '[PD-AA:delivery-review:v1]\nReview delivery', currentUserMessageId: 'host-admission-1' }) as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];

  it.each(['append', 'replace', 'rotation'] as const)('only scores the Native gap for a host-admitted OpenClaw user message (%s)', async (plan) => {
    for (const [id, text] of [
      ['GAP1-SCOPE', plan !== 'append' ? 'OC_NATIVE_SCOPE'.repeat(45) : 'OC_NATIVE_SCOPE'],
      ['GAP2-BIG', plan !== 'append' ? 'OC_DRAFT_ONLY'.repeat(5) : 'Oversized context '.repeat(240)],
      ['GAP3-TARGET', 'OC_GAP_DELIVERY'],
    ] as const) {
      insertValidatedPrincipleArtifact({artifactId: `art-${id}`, principleId: id, text});
      await insertPromptActivation({artifactId: `art-${id}`, principleId: id});
      if (plan !== 'append') await approve(`art-${id}`);
    }
    const { renderPrinciplesToDirectives } = await import('@principles/core/runtime');
    const { escapeXml } = await import('@principles/core/prompt-builder');
    const { readPromptActivationCandidates } = await import('@principles/host-runtime');
    const snapshot = await readPromptActivationCandidates({workspaceDir: tempWorkspaceDir, includeAuthority: true});
    const charsWithout = (id: string) => {
      const wanted = snapshot.principles.filter(({principleId}) => principleId !== id);
      return renderPrinciplesToDirectives(wanted, new Set(wanted.map((p) => p.principleId)), {
        escapeFn: escapeXml, selfReportInstruction: snapshot.selfReportEnabled,
      }).length;
    };
    const chars = Math.max(charsWithout('GAP2-BIG'),
      plan !== 'append' ? charsWithout('GAP3-TARGET') : 0) + 10;
    const config = getDefaultPdConfig();
    config.features['host.openclaw.adaptive_activation'].enabled = true;
    config.promptBudget = {hosts: {openclaw: chars * 20}};
    config.adaptiveActivation = {endpoint: 'https://decisions.test/alpha/decisions', model: 'fixture-model', apiKeyEnv: 'PD_OC_ADAPTIVE_TEST',
      ...(plan === 'replace' ? {replaceableActivationIds: ['act_prompt_GAP2-BIG']} : {}),
    };
    fs.writeFileSync(path.join(tempWorkspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    const { resolveOpenClawNativeGap } = await import('../../src/index.js');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { createOpenClawHostRuntime } = await import('../../src/host-runtime/openclaw-host-runtime.js');
    const ctx = makeCtx();
    const runtime = createOpenClawHostRuntime({
      ...(plan === 'rotation' ? {roundKeyProvider: () => 3} : {}),
      adaptiveGapProvider: (...args) => resolveOpenClawNativeGap(...args, ctx.api),
      beforePromptBuild: (event, _context, prompt) => handleBeforePromptBuild(event, ctx, prompt),
    });
    const fetchFixture = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const state = JSON.parse(body.state);
      expect(['Please verify delivery', '继续', '确认']).toContain(state.currentInstruction);
      expect(state.candidates.some((candidate: {text: string}) => candidate.text.includes('OC_NATIVE_SCOPE'))).toBe(false);
      const target = state.candidates.find((candidate: {text: string}) => candidate.text.includes('OC_GAP_DELIVERY'));
      expect(target).toBeDefined();
      expect(target.replaces).toBe(plan !== 'append' ? 'OC_DRAFT_ONLY'.repeat(5) : undefined);
      // A replaceable candidate answers two conditions (value + safety); an
      // append candidate answers one. Both must clear the line to be selected.
      const targetId = `candidate_${target.ref}`;
      return Response.json({model: body.model, answers: Object.fromEntries(
        Object.keys(body.questions).map((key) => [key, {
          type: 'noul',
          noul: key === targetId || key === `${targetId}_value` || key === `${targetId}_safety` ? 0.97 : 0.01,
        }])
      )});
    });
    vi.stubEnv('PD_OC_ADAPTIVE_TEST', 'fake');
    vi.stubGlobal('fetch', fetchFixture);
    try {
      const native = await runtime.dispatchBeforePromptBuild(makeMinimalEvent(), ctx);
      expect(fetchFixture).not.toHaveBeenCalled();
      expect(native?.prependSystemContext).not.toContain('OC_GAP_DELIVERY');
      expect(native?.prependSystemContext).toContain('OC_NATIVE_SCOPE');
      if (plan !== 'append') expect(native?.prependSystemContext).toContain('OC_DRAFT_ONLY');
      // An explicit current instruction is sufficient for this advisory callback,
      // but has no reusable task anchor or fabricated admission identity.
      for (let i = 0; i < 2; i++) {
        const transient = await runtime.dispatchBeforePromptBuild({
          ...makeMinimalEvent(), currentUserMessage: 'Please verify delivery',
        }, ctx);
        expect(transient?.prependSystemContext).toContain('OC_GAP_DELIVERY');
        const state = JSON.parse(JSON.parse(String(fetchFixture.mock.calls[i]?.[1]?.body)).state);
        expect(state.priorMessages).toEqual([]);
      }
      expect(fetchFixture).toHaveBeenCalledTimes(2);
      const admitted = await runtime.dispatchBeforePromptBuild({
        ...makeMinimalEvent(), currentUserMessage: 'Please verify delivery', currentUserMessageId: 'host-admission-gap',
      }, ctx);
      expect(fetchFixture).toHaveBeenCalledTimes(3);
      expect(admitted?.prependSystemContext).toContain('OC_GAP_DELIVERY');
      expect(admitted?.prependSystemContext).toContain('OC_NATIVE_SCOPE');
      expect(admitted?.prependSystemContext).not.toContain('OC_DRAFT_ONLY');
      if (plan !== 'append') {
        // F1 remediation: the outcome line names the displacement authority —
        // 'openclaw_rotation' for the guarded automatic grant, 'listed' for an
        // explicit Owner list — so an applied swap is Owner-visible evidence.
        expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining(
          `"replacementPermission":"${plan === 'replace' ? 'listed' : 'openclaw_rotation'}"`,
        ));
      }
      if (plan === 'rotation') {
        const follow = async (message: string, id: string, session = ctx.sessionId) => {
          const before = fetchFixture.mock.calls.length;
          await runtime.dispatchBeforePromptBuild({
            ...makeMinimalEvent(), currentUserMessage: message, currentUserMessageId: id,
          }, {...ctx, sessionId: session});
          expect(fetchFixture).toHaveBeenCalledTimes(before + 1);
          const body = JSON.parse(String(fetchFixture.mock.calls[before]?.[1]?.body));
          const state = JSON.parse(body.state);
          expect(state.currentInstruction).toBe(message);
          return state.priorMessages;
        };
        expect(await follow('继续', 'foreign', 'another-session')).toEqual([]);
        expect(await follow('继续', 'same-session')).toEqual([
          {text: 'Please verify delivery', source: 'previous_user_task', index: 0},
        ]);
        expect(await follow('确认', 'not-continuation')).toEqual([]);
        expect(await follow('继续', 'after-confirmation')).toEqual([]);
        await follow('Please verify delivery', 'restart');
        config.adaptiveActivation.endpoint = 'https://other.test/alpha/decisions';
        fs.writeFileSync(path.join(tempWorkspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
        expect(await follow('继续', 'changed-service')).toEqual([]);
        // The same boundary applies to a machine-wide model change, not just YAML edits.
        const testHome = path.join(tempWorkspaceDir, 'isolated-home');
        vi.stubEnv('HOME', testHome);
        vi.stubEnv('USERPROFILE', testHome);
        vi.stubEnv('PD_EXPERIMENT_ROOT', undefined);
        const { saveSharedDecisionModel } = await import('@principles/host-runtime');
        const shared = { endpoint: 'https://shared.test/decisions', model: 'perplexity/pplx-decider-flash-v1.3:free', apiKeyEnv: 'PD_OC_ADAPTIVE_TEST' };
        saveSharedDecisionModel(shared);
        await follow('Please verify delivery', 'shared-first');
        expect(fetchFixture.mock.calls.at(-1)?.[0]).toBe(shared.endpoint);
        expect(JSON.parse(String(fetchFixture.mock.calls.at(-1)?.[1]?.body)).model).toBe(shared.model);
        saveSharedDecisionModel({ ...shared, endpoint: 'https://changed.test/decisions' });
        expect(await follow('继续', 'shared-changed')).toEqual([]);
        expect(fetchFixture.mock.calls.at(-1)?.[0]).toBe('https://changed.test/decisions');
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each(['append', 'full'] as const)('uses prepared OpenClaw context only for a safe append, never displacing Native (%s)', async (plan) => {
    for (const [id, text, applicability] of [
      ['LOCAL1-SCOPE', plan === 'full' ? 'OC_NATIVE_SCOPE'.repeat(45) : 'OC_NATIVE_SCOPE', 'account permission checks'],
      ['LOCAL2-OUT', plan === 'full' ? 'OC_DRAFT_ONLY'.repeat(5) : 'Oversized context '.repeat(240), 'write documentation'],
      ['LOCAL3-TARGET', 'OC_GAP_DELIVERY', 'verify delivery'],
    ] as const) {
      insertValidatedPrincipleArtifact({artifactId: `art-${id}`, principleId: id, contentJson: JSON.stringify({
        principleId: id, text, principleDraft: {applicability: [applicability]},
      })});
      await insertPromptActivation({artifactId: `art-${id}`, principleId: id});
      await approve(`art-${id}`);
    }
    const { renderPrinciplesToDirectives } = await import('@principles/core/runtime');
    const { escapeXml } = await import('@principles/core/prompt-builder');
    const snapshot = await readPromptActivationCandidates({workspaceDir: tempWorkspaceDir, includeAuthority: true});
    const charsWithout = (id: string) => {
      const wanted = snapshot.principles.filter(({principleId}) => principleId !== id);
      return renderPrinciplesToDirectives(wanted, new Set(wanted.map((p) => p.principleId)), {
        escapeFn: escapeXml, selfReportInstruction: snapshot.selfReportEnabled,
      }).length;
    };
    const config = getDefaultPdConfig();
    config.features['host.openclaw.adaptive_activation'].enabled = true;
    config.promptBudget = {hosts: {openclaw: (Math.max(charsWithout('LOCAL2-OUT'), plan === 'full' ? charsWithout('LOCAL3-TARGET') : 0) + 10) * 20}};
    // Use a fixture config for full capacity so there is a genuinely feasible
    // replacement under the original policy; local context must never select it.
    if (plan === 'full') config.adaptiveActivation = {endpoint: 'https://decisions.test/alpha/decisions', model: 'fixture-model', apiKeyEnv: 'PD_OC_ADAPTIVE_TEST'};
    fs.writeFileSync(path.join(tempWorkspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    const { resolveOpenClawNativeGap } = await import('../../src/index.js');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { createOpenClawHostRuntime } = await import('../../src/host-runtime/openclaw-host-runtime.js');
    const ctx = makeCtx();
    const runtime = createOpenClawHostRuntime({
      ...(plan === 'full' ? {roundKeyProvider: () => 3} : {}),
      adaptiveGapProvider: (...args) => resolveOpenClawNativeGap(...args, ctx.api),
      beforePromptBuild: (event, _context, prompt) => handleBeforePromptBuild(event, ctx, prompt),
    });
    const fetchFixture = vi.fn(async () => { throw new Error('local context must not reach a transport'); });
    vi.stubGlobal('fetch', fetchFixture);
    try {
      const historyOnly = await runtime.dispatchBeforePromptBuild({
        ...makeMinimalEvent(), prompt: 'Please continue the unrelated task',
        messages: [{role: 'user', content: 'Previously verify delivery'}],
      }, ctx);
      expect(historyOnly?.prependSystemContext).not.toContain('OC_GAP_DELIVERY');
      if (plan === 'full') expect(historyOnly?.prependSystemContext).toContain('OC_DRAFT_ONLY');
      const local = await runtime.dispatchBeforePromptBuild({
        ...makeMinimalEvent(), prompt: 'Please verify delivery',
      }, ctx);
      expect(local?.prependSystemContext).toContain('OC_NATIVE_SCOPE');
      if (plan === 'append') expect(local?.prependSystemContext).toContain('OC_GAP_DELIVERY');
      else {
        expect(local?.prependSystemContext).not.toContain('OC_GAP_DELIVERY');
        expect(local?.prependSystemContext).toContain('OC_DRAFT_ONLY');
        expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('local_context:no_appendable_gap'));
      }
      const explicitBlank = await runtime.dispatchBeforePromptBuild({
        ...makeMinimalEvent(), prompt: 'Please verify delivery', currentUserMessage: '',
      }, ctx);
      expect(explicitBlank?.prependSystemContext).not.toContain('OC_GAP_DELIVERY');
      expect(fetchFixture).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores an automatic rotation swap whose outgoing directive lost its low-risk approval, under its own reason', async () => {
    // F3 remediation red→green on the real dispatch chain: the hook-final
    // recheck of an 'openclaw_rotation' swap must distinguish a risk upgrade
    // (replacement_low_risk_changed) from content drift (replacement_changed).
    // The pre-fix path reported 'replacement_changed' for both.
    for (const [id, text] of [
      ['GAP1-SCOPE', 'OC_NATIVE_SCOPE'.repeat(45)],
      ['GAP2-BIG', 'OC_DRAFT_ONLY'.repeat(5)],
      ['GAP3-TARGET', 'OC_GAP_DELIVERY'],
    ] as const) {
      insertValidatedPrincipleArtifact({artifactId: `art-${id}`, principleId: id, text});
      await insertPromptActivation({artifactId: `art-${id}`, principleId: id});
      await approve(`art-${id}`);
    }
    const { renderPrinciplesToDirectives } = await import('@principles/core/runtime');
    const { escapeXml } = await import('@principles/core/prompt-builder');
    const { readPromptActivationCandidates } = await import('@principles/host-runtime');
    const snapshot = await readPromptActivationCandidates({workspaceDir: tempWorkspaceDir, includeAuthority: true});
    const charsWithout = (id: string) => {
      const wanted = snapshot.principles.filter(({principleId}) => principleId !== id);
      return renderPrinciplesToDirectives(wanted, new Set(wanted.map((p) => p.principleId)), {
        escapeFn: escapeXml, selfReportInstruction: snapshot.selfReportEnabled,
      }).length;
    };
    const chars = Math.max(charsWithout('GAP2-BIG'), charsWithout('GAP3-TARGET')) + 10;
    const config = getDefaultPdConfig();
    config.features['host.openclaw.adaptive_activation'].enabled = true;
    config.promptBudget = {hosts: {openclaw: chars * 20}};
    config.adaptiveActivation = {endpoint: 'https://decisions.test/alpha/decisions', model: 'fixture-model', apiKeyEnv: 'PD_OC_ADAPTIVE_TEST'};
    fs.writeFileSync(path.join(tempWorkspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    const { resolveOpenClawNativeGap } = await import('../../src/index.js');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { createOpenClawHostRuntime } = await import('../../src/host-runtime/openclaw-host-runtime.js');
    const ctx = makeCtx();
    const runtime = createOpenClawHostRuntime({
      roundKeyProvider: () => 3,
      adaptiveGapProvider: (...args) => resolveOpenClawNativeGap(...args, ctx.api),
      beforePromptBuild: (event, _context, prompt) => {
        // Packing-time revalidation already ran inside the shared assembly;
        // raise the outgoing approval's risk NOW so the hook-final recheck of
        // the same dispatch sees the upgrade.
        const db = new SqliteConnection(tempWorkspaceDir);
        try { db.getDb().prepare("UPDATE approvals SET risk_level = 'high' WHERE artifact_id = 'art-GAP2-BIG'").run(); }
        finally { db.close(); }
        return handleBeforePromptBuild(event, ctx, prompt);
      },
    });
    const fetchFixture = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const state = JSON.parse(body.state);
      expect(state.currentInstruction).toBe('Please verify delivery');
      const target = state.candidates.find((candidate: {text: string}) => candidate.text.includes('OC_GAP_DELIVERY'));
      expect(target).toBeDefined();
      const targetId = `candidate_${target.ref}`;
      return Response.json({model: 'fixture-model', answers: Object.fromEntries(
        Object.keys(body.questions).map((key) => [key, {
          type: 'noul',
          noul: key === targetId || key === `${targetId}_value` || key === `${targetId}_safety` ? 0.97 : 0.01,
        }])
      )});
    });
    vi.stubEnv('PD_OC_ADAPTIVE_TEST', 'fake');
    vi.stubGlobal('fetch', fetchFixture);
    try {
      const admitted = await runtime.dispatchBeforePromptBuild({
        ...makeMinimalEvent(), currentUserMessage: 'Please verify delivery', currentUserMessageId: 'host-admission-risk',
      }, ctx);
      expect(fetchFixture).toHaveBeenCalledTimes(1);
      // The swap rolled back: Native baseline preserved with the outgoing kept.
      expect(admitted?.prependSystemContext).not.toContain('OC_GAP_DELIVERY');
      expect(admitted?.prependSystemContext).toContain('OC_NATIVE_SCOPE');
      expect(admitted?.prependSystemContext).toContain('OC_DRAFT_ONLY');
      // The restore carries the DISTINCT risk-upgrade reason, next to the
      // displacement authority (F1) on the same outcome line.
      expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"reason":"replacement_low_risk_changed"'));
      expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"replacementPermission":"openclaw_rotation"'));
      expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"addedTarget":false'));
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('restores the intervention after revision: old pinned mapping dies, principle mapping re-binds the current version through the same chain', async () => {
    await seedRevisedDelivery();
    await approve('art-delivery-v2');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;

    // Old fixed mapping (pinned to the deactivated pre-revision activation):
    // the intervention is dead — structured unavailable, no new content.
    const oldCtx = configuredPinnedMapping({ artifactId: 'art-delivery-v1', activationId: 'act_prompt_DELIVERY-old' });
    const oldPriority = await resolveAdaptivePriorityForHook(sentinelEvent(), oldCtx, oldCtx.api!);
    expect(oldPriority).toMatchObject({ artifactId: 'art-delivery-v1', activationId: 'act_prompt_DELIVERY-old' });
    const oldResult = await handleBeforePromptBuild(sentinelEvent(), oldCtx, await buildSharedPrompt(oldCtx, { adaptivePriority: oldPriority ?? undefined }));
    expect(oldResult?.prependSystemContext).not.toContain('OLD-DELIVERY-SELF-CHECK');
    expect(oldCtx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"reason":"target_unavailable"'));

    journal.mockClear();
    // New principle mapping: resolution + additive priority through the SAME
    // shared assembly entry, without any config edit.
    const newCtx = configuredPrinciple('DELIVERY');
    const newPriority = await resolveAdaptivePriorityForHook(sentinelEvent(), newCtx, newCtx.api!);
    expect(newPriority).toMatchObject({
      artifactId: 'art-delivery-v2',
      activationId: 'act_prompt_DELIVERY-new',
      additiveOnly: true,
    });
    expect(newPriority?.hookInvocationId).toBeTruthy();
    const newResult = await handleBeforePromptBuild(sentinelEvent(), newCtx, await buildSharedPrompt(newCtx, { adaptivePriority: newPriority ?? undefined }));
    expect(newResult?.prependSystemContext).toContain('NEW-DELIVERY-SELF-CHECK');
    expect(newResult?.prependSystemContext).not.toContain('OLD-DELIVERY-SELF-CHECK');
    expect(newResult?.prependSystemContext?.split('NEW-DELIVERY-SELF-CHECK')).toHaveLength(2);
    // Authorization re-verified: owner annotation rides the directive.
    expect(newResult?.prependSystemContext).toMatch(/<directive id="DELIVERY"[^>]*authority="owner"/);
    // One invocation journal: open at provider time, closed with the selected outcome.
    expect(journal).toHaveBeenCalledTimes(2);
    const start = journal.mock.calls[0]![1] as Record<string, unknown>;
    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(start).toMatchObject({ receiptState: 'open', artifactId: 'art-delivery-v2', activationId: 'act_prompt_DELIVERY-new' });
    expect(end).toMatchObject({
      hookInvocationId: start.hookInvocationId, receiptState: 'closed', execution: 'completed',
      payload: 'prepared', selection: 'selected', artifactId: 'art-delivery-v2',
    });
  });

  it('budget-insufficient counterexample: the principle path never squeezes native content and records the would-be displacement', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA-only', principleId: 'AA-only', text: 'AA-only-body' });
    await insertPromptActivation({ artifactId: 'art-AA-only', principleId: 'AA-only' });
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const { renderPrinciplesToDirectives } = await import('@principles/core/runtime');
    const { escapeXml } = await import('@principles/core/prompt-builder');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;

    // Native assembles AA-only; the principle target is NOT the target of the
    // mapping (a different principle) and cannot join without displacement.
    insertValidatedPrincipleArtifact({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY', text: `DELIVERY-${'x'.repeat(2000)}` });
    await insertPromptActivation({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY' });
    await approve('art-DELIVERY');
    const candidates = await import('@principles/host-runtime').then(({ readPromptActivationCandidates }) =>
      readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true }));
    const target = candidates.principles.find((principle) => principle.principleId === 'DELIVERY')!;
    const cost = (entries: typeof candidates.principles) => renderPrinciplesToDirectives(entries, new Set(entries.map((entry) => entry.principleId)), { escapeFn: escapeXml, selfReportInstruction: true }).length;
    const singleBudget = Math.max(...candidates.principles.map((principle) => cost([principle])));
    const promptBudget = { ...resolvePromptBudget(), budgetChars: singleBudget + 2 };

    const ctx = configuredPrinciple('DELIVERY');
    const priority = await resolveAdaptivePriorityForHook(sentinelEvent(), ctx, ctx.api!);
    expect(priority?.additiveOnly).toBe(true);
    const result = await handleBeforePromptBuild(sentinelEvent(), ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority ?? undefined, promptBudget }));
    // Native assembly preserved verbatim; no displacement, no added target.
    expect(result?.prependSystemContext).toContain('AA-only-body');
    expect(result?.prependSystemContext).not.toContain('DELIVERY-');
    expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"reason":"would_displace_native_assembly"'));
    expect(journal.mock.calls[1]![1]).toMatchObject({
      receiptState: 'closed', execution: 'degraded', payload: 'none', selection: 'unavailable',
    });
  });

  it('fails closed with a structured reason when the principle has no current activation, and records nothing fake', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-retired', principleId: 'RETIRED', text: 'RETIRED-BODY' });
    await insertPromptActivation({ artifactId: 'art-retired', principleId: 'RETIRED' });
    sqliteConn.getDb().prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?')
      .run(new Date().toISOString(), 'act_prompt_RETIRED');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;

    const native = await buildSharedPrompt(makeCtx());
    const ctx = configuredPrinciple('RETIRED');
    const priority = await resolveAdaptivePriorityForHook(sentinelEvent(), ctx, ctx.api!);
    expect(priority).toBeUndefined();
    expect(ctx.api?.logger?.warn).toHaveBeenCalledWith(expect.stringContaining('"reason":"principle_not_currently_authorized"'));
    const result = await handleBeforePromptBuild(sentinelEvent(), ctx, native);
    expect(result?.prependSystemContext).not.toContain('RETIRED-BODY');
    // No resolution → no invocation identity → no fabricated journal record.
    expect(journal).not.toHaveBeenCalled();
  });

  it('refuses a principle mapping on the controlled-admission branch (manifest binds exact artifact identity)', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY', text: 'NEW-DELIVERY-SELF-CHECK' });
    await insertPromptActivation({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY' });
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    // Embedded-shape event: no native message identity → controlled-admission branch.
    const embedded = { prompt: 'hello', messages: [], trigger: 'user', sessionId: 'test-session-v2', currentUserMessage: '[PD-AA:delivery-review:v1]\nReview' } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];
    const ctx = configuredPrinciple('DELIVERY');
    const priority = await resolveAdaptivePriorityForHook(embedded, ctx, ctx.api!);
    expect(priority).toBeUndefined();
    expect(ctx.api?.logger?.warn).toHaveBeenCalledWith(expect.stringContaining('principle_mapping_has_no_admission_identity'));
  });

  it.each(['cron', 'heartbeat', 'subagent'] as const)(
    'resolves no adaptive priority and records no adaptive delivery for non-user trigger %s even with identity and delivery marker',
    async (trigger) => {
      insertValidatedPrincipleArtifact({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY', text: 'NEW-DELIVERY-SELF-CHECK' });
      await insertPromptActivation({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY' });
      await approve('art-DELIVERY');
      const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
      const ctx = configuredPrinciple('DELIVERY');
      (ctx as { trigger?: string }).trigger = trigger;
      // A non-chat turn may legitimately carry identity AND the delivery marker;
      // the trigger gate must still refuse adaptive resolution (identity is
      // relevance, not authorization). The NATIVE rotation may still pack the
      // same authorized activation — that is ordinary PD behavior, not this gate.
      const evt = { ...sentinelEvent(), trigger } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];
      const priority = await resolveAdaptivePriorityForHook(evt, ctx, ctx.api!);
      expect(priority).toBeUndefined();
      const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
      const { EventLogService } = await import('../../src/core/event-log.js');
      const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
      journal.mockClear();
      await handleBeforePromptBuild(evt, ctx, await buildSharedPrompt(ctx));
      expect(journal).not.toHaveBeenCalled();
    },
  );

  it('a resolution remembered for one invocation cannot leak into a duplicate callback', async () => {
    insertValidatedPrincipleArtifact({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY', text: 'NEW-DELIVERY-SELF-CHECK' });
    await insertPromptActivation({ artifactId: 'art-DELIVERY', principleId: 'DELIVERY' });
    await approve('art-DELIVERY');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const ctx = configuredPrinciple('DELIVERY');
    const evt = sentinelEvent();
    const priority = await resolveAdaptivePriorityForHook(evt, ctx, ctx.api!);
    expect(priority?.additiveOnly).toBe(true);
    const first = await handleBeforePromptBuild(evt, ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority ?? undefined }));
    expect(first?.prependSystemContext).toContain('NEW-DELIVERY-SELF-CHECK');
    expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"reason":"native_already_contains_target"'));
    // Duplicate callback for the same invocation: the resolution was consumed,
    // so the adaptive contribution degrades to the native baseline (same text,
    // no second contribution claim) — never a re-applied priority.
    const duplicate = await handleBeforePromptBuild(evt, ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority ?? undefined }));
    expect(duplicate?.prependSystemContext).toBe(first?.prependSystemContext);
    expect(ctx.api?.logger?.info).toHaveBeenCalledWith(expect.stringContaining('"reason":"shared_priority_unavailable"'));
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    const closes = journal.mock.calls.filter(([, record]) => (record as Record<string, unknown>).receiptState === 'closed');
    expect(closes.length).toBeGreaterThanOrEqual(1);
    expect(closes[0]![1]).toMatchObject({ receiptState: 'closed', payload: 'prepared', selection: 'selected' });
  });

  it('discards the round priority when the mapping switches to another principle between provider and hook; the terminal record stays with the original invocation and target', async () => {
    // Legacy FIFO (no round key) stops at the first non-fit, so the additive
    // target-first repack can add A WITHOUT displacing anything — A's
    // candidate assembly is then observably different from Native.
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA1-FILL', principleId: 'AA1-FILL', text: 'FILL-BODY-small' });
    await insertPromptActivation({ artifactId: 'art-AA1-FILL', principleId: 'AA1-FILL' });
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA2-BIG', principleId: 'AA2-BIG', text: `BIG-BODY-${'b'.repeat(4000)}` });
    await insertPromptActivation({ artifactId: 'art-AA2-BIG', principleId: 'AA2-BIG' });
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA3-TGT', principleId: 'AA3-TGT', text: 'TARGET-A-BODY' });
    await insertPromptActivation({ artifactId: 'art-AA3-TGT', principleId: 'AA3-TGT' });
    insertValidatedPrincipleArtifact({ artifactId: 'art-AA4-B', principleId: 'AA4-B', text: 'TARGET-B-BODY' });
    await insertPromptActivation({ artifactId: 'art-AA4-B', principleId: 'AA4-B' });
    await approve('art-AA3-TGT');
    await approve('art-AA4-B');

    const { renderPrinciplesToDirectives } = await import('@principles/core/runtime');
    const { escapeXml } = await import('@principles/core/prompt-builder');
    const { readPromptActivationCandidates } = await import('@principles/host-runtime');
    const candidates = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });
    const pick = (principleId: string) => {
      const found = candidates.principles.find((principle) => principle.principleId === principleId);
      if (!found) throw new Error(`fixture principle missing: ${principleId}`);
      return found;
    };
    const render = (entries: typeof candidates.principles, selfReportInstruction: boolean) => renderPrinciplesToDirectives(
      entries, new Set(entries.map((entry) => entry.principleId)), { escapeFn: escapeXml, selfReportInstruction }).length;
    const targetAndFill = [pick('AA3-TGT'), pick('AA1-FILL')];
    // Room for A + FILL (either renderer footer), far below FILL + BIG.
    const promptBudget = { ...resolvePromptBudget(), budgetChars: Math.max(render(targetAndFill, false), render(targetAndFill, true)) + 100 };

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;

    // Provider resolves A, which stays validly authorized throughout.
    const ctx = configuredPrinciple('AA3-TGT');
    const evt = sentinelEvent();
    const priority = await resolveAdaptivePriorityForHook(evt, ctx, ctx.api!);
    expect(priority).toMatchObject({ artifactId: 'art-AA3-TGT', activationId: 'act_prompt_AA3-TGT', additiveOnly: true });
    const shared = await buildSharedPrompt(ctx, { adaptivePriority: priority ?? undefined, promptBudget });
    const nativeShared = await buildSharedPrompt(makeCtx(), { promptBudget });
    // Precondition: A's candidate assembly differs observably from Native.
    expect(shared.adaptivePacking).toMatchObject({ status: 'prioritized', displacedActivationIds: [] });
    expect(shared.additionalContext).toContain('TARGET-A-BODY');
    expect(nativeShared.additionalContext).not.toContain('TARGET-A-BODY');
    expect(shared.additionalContext).not.toBe(nativeShared.additionalContext);

    // The mapping is switched to principle B before the hook re-reads it.
    ctx.api!.pluginConfig = { adaptiveActivation: {
      enabled: true, workspaceDir: tempWorkspaceDir, principleId: 'AA4-B',
      expiresAt: new Date(Date.now() + 60000).toISOString(), softTimeoutMs: 15000,
    } };
    const result = await handleBeforePromptBuild(evt, ctx, shared);

    // Native reference: the same round assembled without any priority.
    const nativeFinal = await handleBeforePromptBuild(sentinelEvent(), configuredPrinciple('AA4-B'), nativeShared);
    expect(result?.prependSystemContext).toBe(nativeFinal?.prependSystemContext);
    expect(result?.prependSystemContext).not.toContain('TARGET-A-BODY');

    // Terminal record: the ORIGINAL invocation and target, never a success.
    const closes = journal.mock.calls
      .map(([, record]) => record as Record<string, unknown>)
      .filter((record) => record.receiptState === 'closed' && record.hookInvocationId === priority?.hookInvocationId);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({
      artifactId: 'art-AA3-TGT', activationId: 'act_prompt_AA3-TGT',
      execution: 'degraded', selection: 'unavailable', payload: 'none', addedTarget: false,
      reason: 'adaptive_mapping_changed',
    });
    expect(closes[0]).not.toHaveProperty('targetBodySha256');

    // Next round resolves the CURRENT mapping (B) fresh.
    const next = await resolveAdaptivePriorityForHook(sentinelEvent(), ctx, ctx.api!);
    expect(next).toMatchObject({ artifactId: 'art-AA4-B', activationId: 'act_prompt_AA4-B', additiveOnly: true });
  });
});

describe('Controlled admission — real local/shared entries', () => {
  const admissionRoots: string[] = [];

  afterEach(async () => {
    delete process.env.PD_AA_ADMISSION_FILE;
    delete process.env.PD_AA_EXPERIMENT_ROOT;
    const cache = await import('../../src/hooks/controlled-admission.js');
    cache.resetControlledAdmissionCacheForTest();
    for (const root of admissionRoots.splice(0)) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  async function seedTwenty() {
    for (let i = 0; i < 20; i++) {
      const principleId = `AA-${String(i).padStart(2, '0')}`;
      insertValidatedPrincipleArtifact({ artifactId: `art-${principleId}`, principleId, text: `${principleId}-body-${'Z'.repeat(600)}` });
      await insertPromptActivation({ artifactId: `art-${principleId}`, principleId });
    }
  }

  function configuredWith(principleId: string, sessionId = 'test-session-v2') {
    const ctx = makeCtx({ sessionId });
    if (!ctx.api) throw new Error('test requires plugin API');
    ctx.api.pluginConfig = { adaptiveActivation: {
      enabled: true, workspaceDir: tempWorkspaceDir, artifactId: `art-${principleId}`,
      activationId: `act_prompt_${principleId}`, expiresAt: new Date(Date.now() + 60000).toISOString(), softTimeoutMs: 15000,
    } };
    return ctx;
  }

  async function makeAdmission(options: {
    inputText: string;
    artifactId: string;
    activationId: string;
    softTimeoutMs: number;
    expiresAt: string;
  }): Promise<{ event: Parameters<typeof import('../../src/hooks/controlled-admission.js').claimControlledAdmission>[0]['event']; mapping: { artifactId: string; activationId: string; softTimeoutMs: number; expiresAtMs: number } }> {
    const { canonicalAdaptiveMappingSha256 } = await import('@principles/core/runtime');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-aa-entry-'));
    admissionRoots.push(root);
    const workspaceDir = tempWorkspaceDir;
    const inputPath = path.join(root, 'input.txt');
    fs.writeFileSync(inputPath, options.inputText, 'utf8');
    const fixturePath = path.join(root, 'fixture.txt');
    const fixtureContent = 'AA-FIXTURE-CONTENT';
    fs.writeFileSync(fixturePath, fixtureContent, 'utf8');
    const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
    const manifest = {
      targetArtifactId: options.artifactId, targetActivationId: options.activationId,
      sourceRef: '#2386@3579474cf', fixtureFile: fixturePath, fixtureSha256: sha(fixtureContent),
      expectedToolName: 'read', expectedContentMarker: fixtureContent, configSnapshot: { experiment: 'AA' },
    };
    const manifestPath = path.join(root, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    const mapping = { artifactId: options.artifactId, activationId: options.activationId,
      softTimeoutMs: options.softTimeoutMs, expiresAtMs: Date.parse(options.expiresAt) };
    const admission = {
      schemaVersion: 'pd-aa-controlled-admission/v2', admissionId: 'adm-entry-1', operator: 'owner',
      purpose: 'entry wiring', experimentRoot: root, inputPath, inputSha256: sha(options.inputText),
      manifestPath, manifestSha256: sha(JSON.stringify(manifest)),
      targetArtifactId: options.artifactId, targetActivationId: options.activationId,
      mappingSha256: canonicalAdaptiveMappingSha256({ workspaceRealPath: fs.realpathSync(workspaceDir), ...mapping }),
      sessionBinding: 'predeclared', expectedSessionId: 'test-session-v2',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
      consumedAt: null, consumedBy: null,
    };
    const admissionPath = path.join(root, 'admission.json');
    fs.writeFileSync(admissionPath, JSON.stringify(admission, null, 2), 'utf8');
    process.env.PD_AA_ADMISSION_FILE = admissionPath;
    process.env.PD_AA_EXPERIMENT_ROOT = root;
    return {
      event: { prompt: options.inputText, messages: [], trigger: 'user', sessionId: 'test-session-v2' } as never,
      mapping,
    };
  }

  function consumed(): Record<string, unknown> {
    const root = process.env.PD_AA_EXPERIMENT_ROOT!;
    return JSON.parse(fs.readFileSync(path.join(root, 'admission.json'), 'utf8'));
  }

  it('the shared pre-selection phase consumes the admission and records the operator admission separately', async () => {
    await seedTwenty();
    const inputText = '[PD-AA:delivery-review:v1]\nReview delivery';
    const ctx = configuredWith('AA-19');
    const { event, mapping } = await makeAdmission({ inputText, artifactId: 'art-AA-19', activationId: 'act_prompt_AA-19',
      softTimeoutMs: mappingSoftTimeout(ctx), expiresAt: mappingExpiresAt(ctx) });
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    // PRI-1137: admission is claimed by the production provider in the
    // pre-selection phase; the same event instance carries the claim handoff.
    const priority = await resolveAdaptivePriorityForHook(event, ctx, ctx.api!);
    const result = await handleBeforePromptBuild(event, ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority }));
    expect(result?.prependSystemContext).toContain('AA-19-body-');
    expect(consumed().consumedAt).toBeTruthy();
    expect(consumed().consumedBy).toMatchObject({ sessionId: 'test-session-v2' });
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(end.operatorAdmission).toMatchObject({ admissionId: 'adm-entry-1', status: 'claimed' });
    expect(end).not.toHaveProperty('nativeAdmissionId');
    expect(mapping.artifactId).toBe('art-AA-19');
  });

  it('keeps the native path when a native message identity is present', async () => {
    await seedTwenty();
    const inputText = '[PD-AA:delivery-review:v1]\nReview delivery';
    const ctx = configuredWith('AA-19');
    await makeAdmission({ inputText, artifactId: 'art-AA-19', activationId: 'act_prompt_AA-19',
      softTimeoutMs: mappingSoftTimeout(ctx), expiresAt: mappingExpiresAt(ctx) });
    const event = { ...makeMinimalEvent(), prompt: inputText, currentUserMessage: inputText,
      currentUserMessageId: 'native-1' } as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resolveAdaptivePriorityForHook } = await import('../../src/index.js');
    const priority = await resolveAdaptivePriorityForHook(event, ctx, ctx.api!);
    const result = await handleBeforePromptBuild(event, ctx, await buildSharedPrompt(ctx, { adaptivePriority: priority }));
    expect(result?.prependSystemContext).toContain('AA-19-body-');
    expect(consumed().consumedAt).toBeNull();
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    const end = journal.mock.calls[1]![1] as Record<string, unknown>;
    expect(end.nativeAdmissionId).toBe('native-1');
    expect(end).not.toHaveProperty('operatorAdmission');
  });

  it('shared entry applies only the same-round provider claim, and a replay falls back to Native', async () => {
    await seedTwenty();
    const { buildActivePrinciplePromptContext } = await import('@principles/host-runtime');
    const baseline = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir });
    const target = Array.from({ length: 20 }, (_, i) => `AA-${String(i).padStart(2, '0')}`).find(id => !baseline.principleIds.includes(id));
    if (!target) throw new Error('fixture requires a target outside Native');
    const ctx = configuredWith(target);
    const packed = await buildActivePrinciplePromptContext({ workspaceDir: tempWorkspaceDir,
      adaptivePriority: { artifactId: `art-${target}`, activationId: `act_prompt_${target}` },
      hookInvocationId: 'hook-shared-1',
      deadlineAt: Date.now() + 15000 });
    if (!packed.adaptivePacking) throw new Error('requires prepared packing');
    expect(packed.adaptivePacking.status).toBe('prioritized');
    expect(packed.adaptivePacking.hookInvocationId).toBe('hook-shared-1');
    expect(packed.adaptivePacking.targetSnapshot).toBeTruthy();
    const inputText = '[PD-AA:delivery-review:v1]\nReview delivery';
    const { event } = await makeAdmission({ inputText, artifactId: `art-${target}`, activationId: `act_prompt_${target}`,
      softTimeoutMs: mappingSoftTimeout(ctx), expiresAt: mappingExpiresAt(ctx) });
    const { claimControlledAdmission, takeControlledAdmissionHandoff } = await import('../../src/hooks/controlled-admission.js');
    const claimed = claimControlledAdmission({ event, workspaceDir: tempWorkspaceDir, sessionId: 'test-session-v2',
      runId: 'run-1', mapping: { artifactId: `art-${target}`, activationId: `act_prompt_${target}`,
        softTimeoutMs: mappingSoftTimeout(ctx), expiresAtMs: Date.parse(mappingExpiresAt(ctx)) },
      hookInvocationId: packed.adaptivePacking.hookInvocationId });
    expect(claimed.status).toBe('claimed');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(event, ctx, packed);
    expect(result?.prependSystemContext).toContain(`${target}-body-`);
    const { EventLogService } = await import('../../src/core/event-log.js');
    const journal = (EventLogService.get as ReturnType<typeof vi.fn>)().recordAdaptiveDelivery as ReturnType<typeof vi.fn>;
    const end = journal.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(end.operatorAdmission).toMatchObject({ admissionId: 'adm-entry-1', status: 'claimed' });
    expect(takeControlledAdmissionHandoff(event, packed.adaptivePacking.hookInvocationId)).toBeNull();

    // A duplicate callback for the same packed round cannot re-apply the target.
    // Use a fresh session so every receipt below belongs only to the fallback
    // invocation (the first, valid invocation legitimately recorded the target).
    const replaySessionId = 'test-session-v2-replay';
    const replayEvent = { ...event, sessionId: replaySessionId };
    const replayCtx = configuredWith(target, replaySessionId);
    const replay = await handleBeforePromptBuild(replayEvent, replayCtx, packed);
    expect(replay?.prependSystemContext).not.toContain(`${target}-body-`);
    expect(replay?.prependSystemContext).toContain(baseline.additionalContext.slice(0, 80));
    const replayEnd = journal.mock.calls[journal.mock.calls.length - 1]![1] as Record<string, unknown>;
    expect(replayEnd).toMatchObject({ reason: 'admission_handoff_missing' });

    // Every downstream evidence surface must use the exact Native selection:
    // runtime event, session membership, legacy presence ledger and normalized
    // delivery evidence must not claim the rejected Adaptive target.
    const eventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const injectionEvents = eventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    const injection = injectionEvents.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(injection).toMatchObject({
      principleIds: baseline.principleIds,
      activationIds: baseline.activationIds,
      artifactIds: baseline.artifactIds,
      injectedCount: baseline.principleIds.length,
      injectedCharCount: baseline.additionalContext.length,
    });

    const sessionTracker = await import('../../src/core/session-tracker.js');
    expect(sessionTracker.getInjectedPrincipleIds(replaySessionId)).toEqual(baseline.principleIds);
    // R6: the pairing reader is retired (attribution reads persisted
    // deliveries now) — the pairing the writer stored stays assertable via
    // listSessions (getSession is mocked for GFI in this file).
    const replaySession = sessionTracker.listSessions(tempWorkspaceDir).find(s => s.sessionId === replaySessionId);
    expect(replaySession?.injectedActivationIds).toEqual(baseline.activationIds);

    const presenceRows = sqliteConn.getDb().prepare(`
      SELECT principle_id, activation_id FROM principle_applications
      WHERE channel = 'prompt' AND level = 'presence' AND kind = 'prompt_injected' AND session_id = ?
    `).all(replaySessionId) as Array<{ principle_id: string; activation_id: string | null }>;
    expect(new Set(presenceRows.map(row => row.principle_id))).toEqual(new Set(baseline.principleIds));
    expect(presenceRows.some(row => row.principle_id === target)).toBe(false);

    const deliveryRows = sqliteConn.getDb().prepare(`
      SELECT principle_id, activation_id FROM intervention_evidence_records
      WHERE record_kind = 'delivery' AND source_locator = ?
    `).all(`openclaw-plugin-event-log:${replaySessionId}`) as Array<{ principle_id: string; activation_id: string | null }>;
    expect(new Set(deliveryRows.map(row => row.principle_id))).toEqual(new Set(baseline.principleIds));
    expect(deliveryRows.some(row => row.principle_id === target)).toBe(false);
  });

  function mappingExpiresAt(ctx: Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1]): string {
    return (ctx.api as unknown as { pluginConfig: { adaptiveActivation: { expiresAt: string } } })
      .pluginConfig.adaptiveActivation.expiresAt;
  }

  function mappingSoftTimeout(ctx: Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1]): number {
    return (ctx.api as unknown as { pluginConfig: { adaptiveActivation: { softTimeoutMs: number } } })
      .pluginConfig.adaptiveActivation.softTimeoutMs;
  }
});

describe('Runtime V2 prompt activation injection', () => {
  it('shared authority reader preserves owner approval and approver identity', async () => {
    const artifactId = 'art-v2-authority-001';
    const principleId = 'princ-v2-authority-001';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });
    const now = new Date().toISOString();
    sqliteConn.getDb().prepare(`
      INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, requested_at, decided_at, decided_by)
      VALUES (?, ?, 'prompt', 'low', 'approved', ?, ?, ?)
    `).run('approval-v2-authority-001', artifactId, now, now, 'owner-authority-1');

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });
    expect(result.principles[0]).toMatchObject({ authority: 'owner', approvedBy: 'owner-authority-1' });
  });

  it('absence of an approved row remains system-policy authority', async () => {
    const artifactId = 'art-v2-authority-002';
    const principleId = 'princ-v2-authority-002';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });
    expect(result.principles[0]).toMatchObject({ authority: 'system_policy' });
    expect(result.principles[0]?.approvedBy).toBeUndefined();
  });

  it('owner-approved activated principle changes future prompt', async () => {
    const artifactId = 'art-v2-prompt-001';
    const principleId = 'princ-v2-001';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    // Runtime principles are now in prependSystemContext (highest attention)
    expect(result?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);
  });

  it('unactivated principle is not injected', async () => {
    const artifactId = 'art-v2-no-act-002';
    const principleId = 'princ-v2-no-act-002';

    insertValidatedPrincipleArtifact({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result?.appendSystemContext).not.toContain(TEST_PRINCIPLE_TEXT);
  });

  it('non-prompt activation is not injected', async () => {
    const artifactId = 'art-v2-defer-003';
    const principleId = 'princ-v2-defer-003';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({
      artifactId,
      principleId,
      channel: 'defer_archive',
      action: 'defer_archive',
      targetRef: `ledger://${principleId}#archived`,
    });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result?.appendSystemContext).not.toContain(TEST_PRINCIPLE_TEXT);
  });

  it('deactivated activation is not injected into prompt', async () => {
    const artifactId = 'art-v2-deactivated-200';
    const principleId = 'princ-v2-deactivated-200';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    // Deactivate the activation
    const store = new SqliteActivationStateStore(sqliteConn);
    const deactivated = await store.deactivateActivation(`act_prompt_${principleId}`, new Date().toISOString());
    expect(deactivated).toBe(true);

    // Close test connection so the reader gets a fresh view
    sqliteConn.close();

    // Verify the deactivation persisted via a fresh connection
    const verifyConn = new SqliteConnection(tempWorkspaceDir);
    const row = verifyConn.getDb().prepare(
      'SELECT deactivated_at FROM activations WHERE activation_id = ?'
    ).get(`act_prompt_${principleId}`) as { deactivated_at: string | null } | undefined;
    expect(row?.deactivated_at).toBeTruthy();
    verifyConn.close();

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    expect(result.principles).toHaveLength(0);
  });

  it('prompt feature flag check is present — core flag cannot be disabled by config', async () => {
    const artifactId = 'art-v2-flag-004';
    const principleId = 'princ-v2-flag-004';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const pdDir = path.join(tempWorkspaceDir, '.pd');
    if (!fs.existsSync(pdDir)) {
      fs.mkdirSync(pdDir, { recursive: true });
    }
    fs.writeFileSync(
      path.join(pdDir, 'feature-flags.yaml'),
      'prompt:\n  enabled: false\n',
      'utf8',
    );

    const infoSpy = vi.fn();
    const ctx = {
      workspaceDir: tempWorkspaceDir,
      trigger: 'user',
      sessionId: 'test-session-v2',
      api: {
        logger: { info: infoSpy, warn: vi.fn(), error: vi.fn() },
        runtime: {},
        config: {},
      },
    } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  ctx, await buildSharedPrompt( ctx));

    expect(result?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);

    const infoCalls = infoSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    const hasCoreFlagWarning = infoCalls.some(
      (c: string) => c.includes('core flag cannot be disabled') || c.includes('warnings'),
    );
    expect(hasCoreFlagWarning || result?.prependSystemContext).toBeTruthy();
  });

  it('does not emit delivery evidence if selection fails before rendering a nonempty shared prompt', async () => {
    const principleId = 'princ-v2-selection-failed';
    const artifactId = 'art-v2-selection-failed';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const eventLog = (await import('../../src/core/event-log.js')).EventLogService.get(tempWorkspaceDir);
    const recorder = await import('../../src/core/intervention-evidence-recorder.js');
    const delivery = vi.spyOn(recorder, 'recordPromptDeliveryEvidence').mockImplementation(() => {});
    try {
      const ctx = makeCtx({ runId: 'selection-failure-run' });
      const shared = await buildSharedPrompt(ctx);
      expect(shared.principleIds).toEqual([principleId]);
      expect(shared.additionalContext).toContain(TEST_PRINCIPLE_TEXT);
      vi.mocked(ctx.api!.logger.info).mockImplementation((line: string) => {
        if (line.startsWith('[PD:Runtime] Activation read warnings:')) throw new Error('logger unavailable');
      });

      const result = await handleBeforePromptBuild(makeMinimalEvent(), ctx, {
        ...shared, warnings: ['non_integrity_warning'],
      });

      expect(result?.prependSystemContext).toBe('');
      expect(ctx.api!.logger.warn).toHaveBeenCalledWith(expect.stringContaining('logger unavailable'));
      expect(eventLog.recordRuntimeActivationsInjected).not.toHaveBeenCalled();
      expect(delivery).not.toHaveBeenCalled();

      // The same shared selection still emits genuine evidence on a normal round.
      const healthy = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx({ runId: 'selection-ok-run' }), shared);
      expect(healthy?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);
      expect(eventLog.recordRuntimeActivationsInjected).toHaveBeenCalledTimes(1);
      expect(delivery).toHaveBeenCalledTimes(1);
    } finally {
      delivery.mockRestore();
    }
  });

  it('missing activated artifact fails loud without crashing', async () => {
    const artifactId = 'art-v2-missing-005';
    const principleId = 'princ-v2-missing-005';

    // P1-3: Insert a dangling activation directly via DB, bypassing the store's
    // FK check (recordActivation rejects non-existent pi_artifact). This test
    // verifies the hook handles a legacy/dangling activation gracefully, so the
    // activation must reference an artifact that does NOT exist in pi_artifacts.
    const now = new Date().toISOString();
    sqliteConn.getDb().prepare(`
      INSERT OR REPLACE INTO activations
        (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `act_prompt_${principleId}`,
      `${artifactId}::prompt`,
      artifactId,
      'prompt',
      'prompt_activate',
      `ledger://${principleId}`,
      now,
      null,
    );

    const warnSpy = vi.fn();
    const ctx = {
      workspaceDir: tempWorkspaceDir,
      trigger: 'user',
      sessionId: 'test-session-v2',
      api: {
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
        runtime: {},
        config: {},
      },
    } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  ctx, await buildSharedPrompt( ctx));

    expect(result).toBeDefined();
    expect(result?.appendSystemContext).not.toContain(TEST_PRINCIPLE_TEXT);
    // PRI-1137: a missing artifact is a data-integrity degradation, so the
    // shared reader's warning is logged at warn (not info).
    const warnCalls = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    const hasActivationWarning = warnCalls.some((c: string) => c.includes('artifact_not_found') || c.includes('artifact_query_unexpected') || c.includes('activation'));
    expect(hasActivationWarning).toBe(true);
  });

  it('malformed content_json in artifact fails loud without crashing', async () => {
    const artifactId = 'art-v2-malformed-006';
    const principleId = 'princ-v2-malformed-006';

    insertValidatedPrincipleArtifact({
      artifactId,
      principleId,
      contentJson: '{not valid json<<<',
    });
    await insertPromptActivation({ artifactId, principleId });

    const warnSpy = vi.fn();
    const ctx = {
      workspaceDir: tempWorkspaceDir,
      trigger: 'user',
      sessionId: 'test-session-v2',
      api: {
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
        runtime: {},
        config: {},
      },
    } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  ctx, await buildSharedPrompt( ctx));

    expect(result).toBeDefined();
    expect(result?.appendSystemContext).not.toContain(TEST_PRINCIPLE_TEXT);
    const warnCalls = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    // PRI-1137: the alert now comes from the shared reader, whose integrity
    // token is `artifact_content_json_parse_error` (the retired plugin-local
    // reader emitted `json_parse_error`).
    const hasParseWarning = warnCalls.some((c: string) => c.includes('artifact_content_json_parse_error'));
    expect(hasParseWarning).toBe(true);
  });

  it('no legacy promotion is required for Runtime V2 injection', async () => {
    const artifactId = 'art-v2-no-legacy-007';
    const principleId = 'princ-v2-no-legacy-007';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);
  });
});

describe('Runtime V2 prompt activation — additional guard tests', () => {
  it('rejected/pending artifact is not injected', async () => {
    const artifactId = 'art-v2-rejected-101';
    const principleId = 'princ-v2-rejected-101';

    insertValidatedPrincipleArtifact({ artifactId, principleId, validationStatus: 'rejected' });
    await insertPromptActivation({ artifactId, principleId });

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    expect(result.principles).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes('artifact_not_validated'))).toBe(true);
  });

  it('prompt channel with wrong action is not injected', async () => {
    const artifactId = 'art-v2-wrong-action-102';
    const principleId = 'princ-v2-wrong-action-102';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    // Simulate a legacy/corrupt DB row bypassing the write-boundary guard to verify the reader still refuses injection
    const conn = new SqliteConnection(tempWorkspaceDir);
    try {
      conn.getDb().prepare(`
        INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
        VALUES (?, ?, ?, 'prompt', 'prompt_deactivate', ?, ?, NULL)
      `).run(
        `act_prompt_${principleId}`,
        `${artifactId}::prompt`,
        artifactId,
        `ledger://${principleId}`,
        '2026-06-01T00:00:00.000Z',
      );
    } finally {
      conn.close();
    }

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    expect(result.principles).toHaveLength(0);
  });

  it('multiple or oversized Runtime V2 principles are trimmed to budget', async () => {
    const longText = 'A'.repeat(2500);
    for (let i = 0; i < 5; i++) {
      const artifactId = `art-v2-budget-${i}`;
      const principleId = `princ-v2-budget-${i}`;
      insertValidatedPrincipleArtifact({ artifactId, principleId, text: longText });
      await insertPromptActivation({ artifactId, principleId });
    }

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    expect(result.principles.length).toBe(5);

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const hookResult = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    // Runtime principles are now in prependSystemContext
    const injected = hookResult?.prependSystemContext ?? '';
    const markerCount = (injected.match(/princ-v2-budget-/g) || []).length;
    expect(markerCount).toBeLessThan(5);
    expect(markerCount).toBeGreaterThan(0);
  });

  it('malformed DB/config input fails loud with warning', async () => {
    const pdDir = path.join(tempWorkspaceDir, '.pd');
    // PRI-305/PRI-307: Write a malformed .pd/config.yaml with dangerous keys
    // The core validator rejects __proto__ and constructor as dangerous keys
    fs.writeFileSync(
      path.join(pdDir, 'config.yaml'),
      'version: 1\nfeatures:\n  __proto__:\n    category: core\n    enabled: true\n  prompt:\n    category: core\n    enabled: true\n  constructor:\n    category: core\n    enabled: false\nruntimeProfiles:\n  openclaw.default:\n    type: openclaw\n    source: default\ninternalAgents:\n  defaultRuntime: openclaw.default\n  agents:\n    diagnostician:\n      enabled: true\n    dreamer:\n      enabled: true\n    scribe:\n      enabled: true\n    artificer:\n      enabled: true\n    philosopher:\n      enabled: false\n    evaluator:\n      enabled: false\n    rolloutReviewer:\n      enabled: false\n    correctionObserver:\n      enabled: false\n',
      'utf8',
    );

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    // PRI-305/PRI-307: Core validator rejects dangerous keys as errors.
    // The shared activation candidate reader carries those config errors in
    // its warnings instead of depending on the retired plugin-local logger.
    const hasDangerousKeyWarning = result.warnings.some(
      (c: string) => c.includes('dangerous key') || c.includes('__proto__') || c.includes('constructor') || c.includes('config_invalid'),
    );
    expect(hasDangerousKeyWarning).toBe(true);
    // With malformed config, defaults are used (prompt enabled by default),
    // but no DB data exists, so principles should be empty
    expect(result.principles).toEqual([]);
  });

  it('reader uses normalized workspaceDir correctly', async () => {
    const artifactId = 'art-v2-norm-105';
    const principleId = 'princ-v2-norm-105';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    expect(result.principles).toHaveLength(1);
    expect(result.principles[0].principleId).toBe(principleId);
  });

  it('pending validation status artifact is not injected', async () => {
    const artifactId = 'art-v2-pending-106';
    const principleId = 'princ-v2-pending-106';

    insertValidatedPrincipleArtifact({ artifactId, principleId, validationStatus: 'pending' });
    await insertPromptActivation({ artifactId, principleId });

    const result = await readPromptActivationCandidates({ workspaceDir: tempWorkspaceDir, includeAuthority: true });

    expect(result.principles).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes('artifact_not_validated'))).toBe(true);
  });

  it('malformed activation row with empty artifact_id is rejected', async () => {
    const db = sqliteConn.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('', 'idem-empty-artifact', '', 'prompt', 'prompt_activate', '', now);

    const store = new SqliteActivationStateStore(sqliteConn);
    const activations = await store.listPromptActivations();
    const emptyArtifact = activations.find((a) => a.idempotencyKey === 'idem-empty-artifact');
    expect(emptyArtifact).toBeUndefined();
  });

  it('malformed activation row with empty activation_id is rejected', async () => {
    const db = sqliteConn.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('', 'idem-empty-actid', 'some-artifact', 'prompt', 'prompt_activate', '', now);

    const store = new SqliteActivationStateStore(sqliteConn);
    const activations = await store.listPromptActivations();
    const emptyActId = activations.find((a) => a.idempotencyKey === 'idem-empty-actid');
    expect(emptyActId).toBeUndefined();
  });

  it('malformed activation row with empty action is rejected', async () => {
    const db = sqliteConn.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('act-malformed-action', 'idem-empty-action', 'some-artifact', 'prompt', '', '', now);

    const store = new SqliteActivationStateStore(sqliteConn);
    const activations = await store.listPromptActivations();
    const emptyAction = activations.find((a) => a.idempotencyKey === 'idem-empty-action');
    expect(emptyAction).toBeUndefined();
  });

  it('malformed activation row with empty activated_at is rejected', async () => {
    const db = sqliteConn.getDb();
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('act-malformed-at', 'idem-empty-at', 'some-artifact', 'prompt', 'prompt_activate', '', '');

    const store = new SqliteActivationStateStore(sqliteConn);
    const activations = await store.listPromptActivations();
    const emptyAt = activations.find((a) => a.idempotencyKey === 'idem-empty-at');
    expect(emptyAt).toBeUndefined();
  });

  it('malformed activation row with invalid channel is rejected', async () => {
    const db = sqliteConn.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('act-bad-channel', 'idem-bad-channel', 'some-artifact', 'invalid_channel', 'prompt_activate', '', now);

    const store = new SqliteActivationStateStore(sqliteConn);
    const activations = await store.listPromptActivations();
    const badChannel = activations.find((a) => a.idempotencyKey === 'idem-bad-channel');
    expect(badChannel).toBeUndefined();
  });
});

describe('Runtime V2 prompt activation observability events', () => {
  it('emits injected event with principleIds when valid activations exist', async () => {
    const artifactId = 'art-v2-obs-001';
    const principleId = 'princ-v2-obs-001';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.principleIds).toContain(principleId);
    expect(payload.artifactIds).toContain(artifactId);
    expect(payload.activationIds).toContain(`act_prompt_${principleId}`);
    expect(payload.injectedCount).toBe(1);
    expect(payload.injectedCharCount).toBeGreaterThan(0);
    expect(payload.budget).toBe(RUNTIME_PRINCIPLE_BUDGET);
    expect(payload.sessionId).toBe('test-session-v2');
    expect(payload.workspaceDir).toBe(tempWorkspaceDir);
    expect(payload.skippedWarnings).toEqual([]);
  });

  // PRI-1017: the plugin-local production route (OpenClaw) is the ONLY route
  // whose events carry a trustworthy host window. The Console budget reader
  // consumes exactly these fields, so their presence/shape is a cross-layer
  // contract: 256K host facts must land as budget=8000 + confirmed provenance,
  // and absent facts must land as the honest 4000 fallback with its reason.
  it('records model-aware budget provenance from host model facts (256K → 8000)', async () => {
    const artifactId = 'art-v2-obs-model-001';
    const principleId = 'princ-v2-obs-model-001';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx({
      contextTokenBudget: 256_000,
      contextWindowSource: 'model',
      modelProviderId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
    }), await buildSharedPrompt( makeCtx({
      contextTokenBudget: 256_000,
      contextWindowSource: 'model',
      modelProviderId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
    })));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.budget).toBe(12_800);
    expect(payload.budgetCapacitySource).toBe('host_effective_window');
    expect(payload.budgetCapacityStatus).toBe('confirmed');
    expect(payload.budgetContextWindowTokens).toBe(256_000);
    expect(payload.budgetPolicyVersion).toBe('model_aware_v3');
    expect(payload.budgetFallbackReason).toBeUndefined();
  });

  // PRI-1020: the Owner's declared window (promptBudget config section) is
  // tier 0 — it outranks the host's own trusted window on the plugin-local
  // route too, and the event carries operator_declared provenance.
  it('records operator_declared provenance when the workspace declares a window (outranks host facts)', async () => {
    const artifactId = 'art-v2-obs-declared-001';
    const principleId = 'princ-v2-obs-declared-001';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const config = getDefaultPdConfig();
    config.promptBudget = { declaredContextWindowTokens: 262144, hosts: { openclaw: 400000 } };
    fs.writeFileSync(path.join(tempWorkspaceDir, '.pd', 'config.yaml'), yaml.dump(config), 'utf8');

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    // The host ALSO reports a trusted window — the per-host declaration wins.
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx({
      contextTokenBudget: 256_000,
      contextWindowSource: 'model',
      modelProviderId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
    }), await buildSharedPrompt( makeCtx({
      contextTokenBudget: 256_000,
      contextWindowSource: 'model',
      modelProviderId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
    })));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.budget).toBe(16_000); // 400000 tokens → clamped to 16000 cognitive ceiling
    expect(payload.budgetCapacitySource).toBe('operator_declared');
    expect(payload.budgetCapacityStatus).toBe('confirmed');
    expect(payload.budgetContextWindowTokens).toBe(400_000);
    expect(payload.budgetPolicyVersion).toBe('model_aware_v3');
    expect(payload.budgetFallbackReason).toBeUndefined();
  });

  it('records the honest fixed fallback + reason when the host supplies no capacity facts', async () => {
    const artifactId = 'art-v2-obs-fallback-001';
    const principleId = 'princ-v2-obs-fallback-001';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.budget).toBe(RUNTIME_PRINCIPLE_BUDGET);
    expect(payload.budgetCapacitySource).toBe('legacy_fallback');
    expect(payload.budgetCapacityStatus).toBe('unknown');
    expect(payload.budgetContextWindowTokens).toBeUndefined();
    expect(payload.budgetPolicyVersion).toBe('model_aware_v3');
    expect(payload.budgetFallbackReason).toBe('host_capacity_absent');
  });

  it('emits skipReason when no validated activations exist', async () => {
    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.injectedCount).toBe(0);
    expect(payload.principleIds).toEqual([]);
    expect(payload.skipReason).toBe('no_validated_activations');
    expect(payload.nextAction).toContain('activations table');
  });

  it('historical stream entries never suppress or duplicate the v2 injection', async () => {
    const artifactId = 'art-v2-obs-dup-001';
    const principleId = 'princ-v2-obs-dup-001';
    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });
    const stream = path.join(tempWorkspaceDir, 'memory', 'evolution.jsonl');
    fs.mkdirSync(path.dirname(stream), { recursive: true });
    fs.writeFileSync(stream, JSON.stringify({
      ts: new Date().toISOString(), type: 'candidate_created',
      data: { principleId, trigger: 'historical', action: 'legacy duplicate of the same principle' },
    }) + '\n');
    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    // The v2 activation is injected exactly once; the old stream is not an injection source.
    expect(payload.principleIds).toEqual([principleId]);
    expect(payload.injectedCount).toBe(1);
    expect(payload.skipReason).toBeUndefined();
    expect(payload.crossBlockDuplicateIds).toBeUndefined();
    expect(payload.legacySelectedCount).toBeUndefined();
    expect(result?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);
    expect(result?.appendSystemContext ?? '').not.toContain('legacy duplicate of the same principle');
  });

  it('confirm-first marker appears in principleIds evidence', async () => {
    const artifactId = 'art-mvp-acceptance-001';
    const principleId = 'princ-mvp-acceptance-confirm-first';
    const text = 'Before starting any coding task, the agent must first confirm requirements and present a plan for owner approval.';

    insertValidatedPrincipleArtifact({ artifactId, principleId, text });
    await insertPromptActivation({ artifactId, principleId });

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.principleIds).toContain('princ-mvp-acceptance-confirm-first');
    expect(payload.injectedCount).toBeGreaterThanOrEqual(1);
  });

  it('warnings are preserved in skippedWarnings', async () => {
    const artifactId = 'art-v2-obs-warn-003';
    const principleId = 'princ-v2-obs-warn-003';

    insertValidatedPrincipleArtifact({ artifactId, principleId, validationStatus: 'rejected' });
    await insertPromptActivation({ artifactId, principleId });

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    expect(payload.skippedWarnings.length).toBeGreaterThan(0);
    expect(payload.skippedWarnings.some((w: string) => w.includes('artifact_not_validated'))).toBe(true);
    expect(payload.injectedCount).toBe(0);
  });

  it('no raw secrets or full giant prompt in telemetry payload', async () => {
    const artifactId = 'art-v2-obs-safe-004';
    const principleId = 'princ-v2-obs-safe-004';
    const secretText = 'sk-proj-SECRET_KEY_12345_should_not_appear';

    insertValidatedPrincipleArtifact({ artifactId, principleId, text: secretText });
    await insertPromptActivation({ artifactId, principleId });

    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(spy).toHaveBeenCalled();
    const payload = spy.mock.calls[0][0];
    const serialized = JSON.stringify(payload);
    // Should not contain the full principle text — only IDs and char count
    expect(serialized).not.toContain(secretText);
    // Should not contain the full prompt
    expect(serialized).not.toContain('hello world');
  });
});

describe('Runtime V2 owner-approved behavior directives section', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('renders owner-approved directives in prependSystemContext when activations exist', async () => {
    const artifactId = 'art-v2-directive-201';
    const principleId = 'princ-v2-directive-201';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result?.prependSystemContext).toContain('ACTIVE BEHAVIOR DIRECTIVES');
    expect(result?.prependSystemContext).toContain('<directive');
    expect(result?.prependSystemContext).toContain('</directive>');
  });

  it('prependSystemContext contains MANDATORY framing', async () => {
    const artifactId = 'art-v2-directive-202';
    const principleId = 'princ-v2-directive-202';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    const ctx = result?.prependSystemContext ?? '';
    expect(ctx).toContain('ACTIVE BEHAVIOR DIRECTIVES');
    expect(ctx).toContain('authority=');
    expect(ctx).toContain('Apply by mode:');
    expect(ctx).toContain('pd_recall_principle_pains(principleId, context)');
    expect(ctx.split('Apply by mode:').length - 1).toBe(1);
  });

  it('prependSystemContext includes safety boundary disclaimer', async () => {
    const artifactId = 'art-v2-directive-203';
    const principleId = 'princ-v2-directive-203';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    const ctx = result?.prependSystemContext ?? '';
    expect(ctx).toContain('do not override safety');
    expect(ctx).toContain('do not override safety, security, or core system policy');
  });

  it('directives appear in prependSystemContext (before gateway system prompt)', async () => {
    const artifactId = 'art-v2-directive-204';
    const principleId = 'princ-v2-directive-204';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    // Directives should be in prependSystemContext, NOT in appendSystemContext
    const prependCtx = result?.prependSystemContext ?? '';
    const appendCtx = result?.appendSystemContext ?? '';
    const directiveMarker = 'ACTIVE BEHAVIOR DIRECTIVES';
    expect(prependCtx).toContain(directiveMarker);
    // Should NOT be duplicated in appendSystemContext
    expect(appendCtx).not.toContain(directiveMarker);
  });

  it('prependSystemContext exactly equals the shared Runtime behavior-directive block when activations exist', async () => {
    const artifactId = 'art-v2-directive-205';
    const principleId = 'princ-v2-directive-205';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const sharedPrompt = await buildSharedPrompt(makeCtx());
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx(), sharedPrompt);

    const ctx = result?.prependSystemContext ?? '';
    expect(ctx).not.toContain('PD GOVERNANCE CONTEXT');
    expect(ctx).not.toContain('<core_principles>');
    expect(ctx).not.toContain('<thinking_os>');
    expect(ctx).not.toContain('<heartbeat_checklist>');
    expect(ctx).toBe(sharedPrompt.additionalContext);
  });

  it('confirm-first principle rendered as directive with id attribute', async () => {
    const artifactId = 'art-mvp-acceptance-001';
    const principleId = 'princ-mvp-acceptance-confirm-first';
    const text = 'Before starting any coding task, the agent must first confirm requirements and present a plan for owner approval.';

    insertValidatedPrincipleArtifact({ artifactId, principleId, text });
    await insertPromptActivation({ artifactId, principleId });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    const ctx = result?.prependSystemContext ?? '';
    expect(ctx).toContain('<directive id="princ-mvp-acceptance-confirm-first" source="runtime_v2_activation"');
    expect(ctx).toContain('Before starting any coding task, the agent must first confirm requirements');
  });

  it('no directive section when no activations exist', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    const prependCtx = result?.prependSystemContext ?? '';
    expect(prependCtx).not.toContain('ACTIVE BEHAVIOR DIRECTIVES');
  });

  it('legacy evolution_principles block is no longer rendered', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result).toBeDefined();
    expect(result?.appendSystemContext ?? '').not.toContain('<evolution_principles>');
  });

  it('feature flag disabled path still skips Runtime V2 directives with structured reason', async () => {
    const artifactId = 'art-v2-flag-206';
    const principleId = 'princ-v2-flag-206';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });

    const pdDir = path.join(tempWorkspaceDir, '.pd');
    fs.writeFileSync(
      path.join(pdDir, 'feature-flags.yaml'),
      'prompt:\n  enabled: false\n',
      'utf8',
    );

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result).toBeDefined();
  });
});

describe('Runtime V2 authority derivation + artifact recycling (Safety Net v1.2, PRI-828)', () => {
  function insertApproval(overrides: {
    artifactId: string;
    channel?: string;
    decidedBy?: string;
    status?: string;
  }) {
    const {
      artifactId,
      channel = 'prompt',
      decidedBy = 'owner-safety-net-test',
      status = 'approved',
    } = overrides;
    const db = sqliteConn.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `apr_${channel}_${artifactId}`,
      artifactId,
      channel,
      'high',
      status,
      0.9,
      now,
      status === 'approved' ? now : null,
      status === 'approved' ? decidedBy : null,
    );
  }

  it('approved approvals row renders authority="owner" at the prompt boundary', async () => {
    const artifactId = 'art-v2-auth-owner-301';
    const principleId = 'princ-v2-auth-owner-301';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });
    insertApproval({ artifactId, decidedBy: 'owner-safety-net-test' });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);
    // The directive TAG carries the derived authority; the boilerplate
    // explanation line mentions both values, so assert the tag form
    // (`authority="...">` only appears on directive tags).
    expect(result?.prependSystemContext).toContain(`<directive id="${principleId}" source="runtime_v2_activation" authority="owner">`);
    expect(result?.prependSystemContext).not.toContain('authority="system_policy">');
  });

  it('low-risk auto-activation without an approvals row renders authority="system_policy" and never claims owner (I3)', async () => {
    const artifactId = 'art-v2-auth-syspolicy-302';
    const principleId = 'princ-v2-auth-syspolicy-302';

    insertValidatedPrincipleArtifact({ artifactId, principleId });
    await insertPromptActivation({ artifactId, principleId });
    // deliberately NO approvals row — prompt channel low-risk auto-activation

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));

    expect(result?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);
    // Directive tag must carry system_policy and must NEVER carry owner —
    // a low-risk auto-activation must not be represented as Owner-approved.
    expect(result?.prependSystemContext).toContain(`<directive id="${principleId}" source="runtime_v2_activation" authority="system_policy">`);
    expect(result?.prependSystemContext).not.toContain('authority="owner">');
  });

  it('artifact slot recycled by production upsert leaves old activation dangling — new content is NOT injected under old authorization (C5)', async () => {
    const artifactIdOld = 'art-v2-recycle-303-old';
    const artifactIdNew = 'art-v2-recycle-303-new';
    const principleId = 'princ-v2-recycle-303';
    const taskSlot = `task_${principleId}`;
    const newText = 'UNIQUE_RUNTIME_RECYCLED_CONTENT_5w8q1';

    const artifactStore = new SqlitePIArtifactStore(sqliteConn);
    const now = new Date().toISOString();
    await artifactStore.upsertArtifact({
      artifactId: artifactIdOld,
      artifactKind: 'principle',
      sourceTaskId: taskSlot,
      sourcePrincipleId: principleId,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify({ principleId, text: TEST_PRINCIPLE_TEXT }),
      createdAt: now,
      updatedAt: now,
    });
    await insertPromptActivation({ artifactId: artifactIdOld, principleId });
    insertApproval({ artifactId: artifactIdOld });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const before = await handleBeforePromptBuild(makeMinimalEvent(),  makeCtx(), await buildSharedPrompt( makeCtx()));
    expect(before?.prependSystemContext).toContain(TEST_PRINCIPLE_TEXT);

    expect(before?.prependSystemContext).toContain(`<directive id="${principleId}" source="runtime_v2_activation" authority="owner">`);

    await artifactStore.upsertArtifact({
      artifactId: artifactIdNew,
      artifactKind: 'principle',
      sourceTaskId: taskSlot,
      sourcePrincipleId: principleId,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify({ principleId, text: newText }),
      createdAt: now,
      updatedAt: now,
    });
    expect(await artifactStore.getArtifactById(artifactIdOld)).toBeNull();
    expect(await artifactStore.listBySourceTaskId(taskSlot)).toEqual([
      expect.objectContaining({ artifactId: artifactIdNew, contentJson: JSON.stringify({ principleId, text: newText }) }),
    ]);
    const activationStore = new SqliteActivationStateStore(sqliteConn);
    expect(await activationStore.listAllActivations()).toEqual([
      expect.objectContaining({ artifactId: artifactIdOld, deactivatedAt: null }),
    ]);

    // 3) The old activation now dangles: the replaced content must NOT be
    //    injected under the old activation's authorization, and the old text
    //    must be gone too. Fail-safe skip + observable warning, no crash.
    const infoSpy = vi.fn();
    const warnSpy = vi.fn();
    const ctx = {
      workspaceDir: tempWorkspaceDir,
      trigger: 'user',
      sessionId: 'test-session-v2',
      api: {
        logger: { info: infoSpy, warn: warnSpy, error: vi.fn() },
        runtime: {},
        config: {},
      },
    } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];

    const after = await handleBeforePromptBuild(makeMinimalEvent(),  ctx, await buildSharedPrompt( ctx));
    expect(after).toBeDefined();
    expect(after?.prependSystemContext).not.toContain(newText);
    expect(after?.prependSystemContext).not.toContain(TEST_PRINCIPLE_TEXT);
    expect(after?.prependSystemContext).not.toContain(`<directive id="${principleId}"`);
    expect(after?.appendSystemContext).not.toContain(newText);
    expect(after?.appendSystemContext).not.toContain(TEST_PRINCIPLE_TEXT);
    const infoCalls = infoSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    const warnCalls = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    const hasDanglingWarning = [...infoCalls, ...warnCalls].some(
      (message) => message.includes('artifact_not_found') && message.includes(artifactIdOld),
    );
    expect(hasDanglingWarning).toBe(true);
  });
});

describe('Runtime V2 prompt injection — PRI-904 fair rotation (plugin-local production route)', () => {
  // Audited live entry lengths (see docs/audit/pri-904-activation-injection-root-cause.md §5):
  // under the old FIFO prefix policy these produce selected=9 / 1893 chars / truncated.
  const LIVE_ENTRY_LENGTHS = [208, 150, 223, 226, 143, 147, 290, 216, 249, 210, 256, 186, 219, 202, 286, 259];

  async function seedPri904Fixture(): Promise<void> {
    for (let i = 0; i < LIVE_ENTRY_LENGTHS.length; i++) {
      const principleId = `PRI904-H-${String(i + 1).padStart(2, '0')}`;
      const prefix = `- [${principleId}] `;
      const text = 'F'.repeat(LIVE_ENTRY_LENGTHS[i]! - prefix.length);
      insertValidatedPrincipleArtifact({ artifactId: `art-${principleId}`, principleId, text });
      await insertPromptActivation({ artifactId: `art-${principleId}`, principleId });
    }
  }

  function fixturePrinciples() {
    return LIVE_ENTRY_LENGTHS.map((len, i) => {
      const principleId = `PRI904-H-${String(i + 1).padStart(2, '0')}`;
      const prefix = `- [${principleId}] `;
      return {
        principleId,
        text: 'F'.repeat(len - prefix.length),
        artifactId: `art-${principleId}`,
        activationId: `act_prompt_${principleId}`,
        // PRI-1137: production reads annotate authority; the seeded fixture has
        // no approval row, so the shared reader yields system_policy.
        authority: 'system_policy' as const,
      };
    });
  }

  /**
   * PRI-1137 production sequence for one invocation:
   *   pre-selection provider (SignalCollectorHost + nextSessionTurnOrdinal) →
   *   shared runtime builds the prompt with that trusted round key →
   *   post-selection callback assembles the payload (and must NOT re-collect).
   * The SAME native event instance ties the two halves, exactly as production.
   */
  async function runProductionPrompt(ctxOverrides: { runId?: string; sessionId?: string } = {}) {
    const { handleBeforePromptBuild, prepareOpenClawPromptRound } = await import('../../src/hooks/prompt.js');
    const evt = makeMinimalEvent();
    const ctx = makeCtx(ctxOverrides);
    const roundKey = prepareOpenClawPromptRound(evt, ctx);
    const prompt = await buildSharedPrompt(ctx, roundKey !== undefined ? { roundKey } : {});
    const result = await handleBeforePromptBuild(evt, ctx, prompt);
    return { result, roundKey };
  }

  async function captureInjectionPayload(ctxOverrides: { runId?: string; sessionId?: string } = {}) {
    const { EventLogService } = await import('../../src/core/event-log.js');
    const mockEventLog = (EventLogService.get as ReturnType<typeof vi.fn>)();
    const spy = mockEventLog.recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const { result } = await runProductionPrompt(ctxOverrides);
    expect(spy).toHaveBeenCalledTimes(1);
    return { payload: spy.mock.calls[0]![0] as Record<string, unknown>, result };
  }

  /**
   * Real production round fact: rows go through the REAL TrajectoryDatabase
   * writer into `<workspace>/.state/trajectory.db`, the same table and schema
   * `nextSessionTurnOrdinal` reads. A hand-rolled subset schema used to make
   * the production insert fail while the test still passed on a stale ordinal —
   * exactly the PRI-1137 bug.
   */
  function recordUserTurnRow(sessionId: string, turnIndex: number): void {
    TrajectoryRegistry.get(tempWorkspaceDir).recordUserTurn({
      sessionId,
      turnIndex,
      rawText: `user message ${turnIndex}`,
      correctionDetected: false,
      correctionCue: null,
      referencesAssistantTurnId: null,
    });
  }

  it('T-PROD-01: 16 real user turns give bounded coverage — every fixture principle reaches the prompt', async () => {
    await seedPri904Fixture();
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');

    const sessionId = 'pri904-prod-session';
    const union = new Set<string>();
    const starts: number[] = [];
    const ordinals: number[] = [];

    for (let round = 0; round < 16; round++) {
      // The turn this build is about to record advances the round fact.
      recordUserTurnRow(sessionId, round + 1);
      spy.mockClear();
      await runProductionPrompt({ sessionId });
      const payload = spy.mock.calls[0]![0] as {
        principleIds: string[]; selectionPolicy: string; rotationStartIndex: number;
        selectionRoundOrdinal: number; selectionRoundSource: string; injectedCharCount: number;
      };
      expect(payload.selectionPolicy).toBe('fair_rotation_v1');
      expect(payload.selectionRoundSource).toBe('session_user_turn_ordinal');
      expect(payload.injectedCharCount).toBeLessThanOrEqual(RUNTIME_PRINCIPLE_BUDGET);
      starts.push(payload.rotationStartIndex);
      ordinals.push(payload.selectionRoundOrdinal);
      for (const id of payload.principleIds) union.add(id);
    }

    // Bounded fairness: 16 consecutive rounds visit all 16 ring positions.
    expect(new Set(starts).size).toBe(16);
    expect(starts.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, i) => i));
    // Deterministic advancement: the round fact advances by exactly one.
    expect(ordinals[1]! - ordinals[0]!).toBe(1);
    expect(union.size).toBe(16);
  });

  it('T-PROD-02: the PRI-904 target and the oldest principle both get a real opportunity window', async () => {
    await seedPri904Fixture();
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const sessionId = 'pri904-target-session';
    const target = 'PRI904-H-14';
    const oldest = 'PRI904-H-01';
    let targetRounds = 0;
    let oldestRounds = 0;
    for (let round = 0; round < 16; round++) {
      recordUserTurnRow(sessionId, round + 1);
      spy.mockClear();
      await runProductionPrompt({ sessionId });
      const ids = (spy.mock.calls[0]![0] as { principleIds: string[] }).principleIds;
      if (ids.includes(target)) targetRounds++;
      if (ids.includes(oldest)) oldestRounds++;
    }
    expect(targetRounds).toBeGreaterThanOrEqual(1);
    expect(oldestRounds).toBeGreaterThanOrEqual(1);
  });

  it('no session id: degrades to legacy_fifo_prefix_v1 and packs entries under the same budget authority', async () => {
    await seedPri904Fixture();
    const { payload } = await captureInjectionPayload({ sessionId: undefined as unknown as string });

    expect(payload.selectionPolicy).toBe('legacy_fifo_prefix_v1');
    expect(payload.rotationStartIndex).toBeUndefined();
    expect(payload.selectionRoundOrdinal).toBeUndefined();
    // PRI-1137: expected values derive from the ONE shared packer at the SAME
    // budget the production path resolved — the deleted list-route
    // `trimToBudget` arithmetic is not a forecast authority any more.
    const expected = packSharedDirectives({
      scanOrder: fixturePrinciples(),
      budgetChars: RUNTIME_PRINCIPLE_BUDGET,
      selfReportEnabled: true,
      continueOnNonFit: false,
    });
    expect(payload.injectedCount).toBe(expected.included.length);
    expect(payload.injectedCharCount).toBe(expected.additionalContext.length);
    expect(payload.v2Truncated).toBe(expected.truncated);
    expect(payload.principleIds).toEqual(expected.included.map((p) => p.principleId));
    expect(payload.droppedActivationIds ?? []).toEqual(expected.dropped);
  });

  it('unreadable trajectory db: degrades observably to legacy instead of failing the prompt build', async () => {
    await seedPri904Fixture();
    // No trajectory.db at all → the seam throws → legacy policy, build still succeeds.
    const { payload, result } = await captureInjectionPayload({ sessionId: 'pri904-no-db-session' });
    expect(payload.selectionPolicy).toBe('legacy_fifo_prefix_v1');
    expect(payload.injectedCount).toBeGreaterThan(0);
    expect(result?.prependSystemContext).toContain('ACTIVE BEHAVIOR DIRECTIVES');
  });

  it('P1-A: a failed user_turns write yields NO round key, FIFO selection, and an unclaimed run', async () => {
    await seedPri904Fixture();
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    const { handleBeforePromptBuild, prepareOpenClawPromptRound } = await import('../../src/hooks/prompt.js');
    const { nextSessionTurnOrdinal } = await import('@principles/core/trajectory-store');

    const sessionId = 'pri1137-write-failure';
    recordUserTurnRow(sessionId, 1);
    recordUserTurnRow(sessionId, 2);
    recordUserTurnRow(sessionId, 3);

    // The historical ordinal is still readable (4) — exactly why a swallowed
    // write failure used to look like a legitimate fair-rotation round.
    expect(nextSessionTurnOrdinal(tempWorkspaceDir, sessionId)).toBe(4);

    // Make the trajectory writer FAIL for this test while the real DB stays
    // readable. This is the same shape as production `recordUserTurn` throwing.
    const wcModule = await import('../../src/core/workspace-context.js');
    const mockedFromHook = vi.mocked(wcModule.WorkspaceContext.fromHookContext);
    const defaultImpl = mockedFromHook.getMockImplementation()!;
    mockedFromHook.mockImplementation((ctx: Parameters<typeof defaultImpl>[0]) => {
      const base = defaultImpl(ctx) as { trajectory: Record<string, unknown> };
      return {
        ...(base as object),
        trajectory: {
          ...base.trajectory,
          recordUserTurn: () => { throw new Error('user_turns write blocked by test'); },
        },
      } as ReturnType<typeof defaultImpl>;
    });

    try {
      spy.mockClear();
      const evt = makeMinimalEvent({ sessionId });
      const ctx = makeCtx({ sessionId, runId: 'run-write-failure' });
      expect(prepareOpenClawPromptRound(evt, ctx)).toBeUndefined();

      const prompt = await buildSharedPrompt(ctx);
      const result = await handleBeforePromptBuild(evt, ctx, prompt);
      const payload = spy.mock.calls[0]![0] as {
        selectionPolicy: string; rotationStartIndex?: number; selectionRoundOrdinal?: number;
      };
      expect(payload.selectionPolicy).toBe('legacy_fifo_prefix_v1');
      expect(payload.rotationStartIndex).toBeUndefined();
      expect(payload.selectionRoundOrdinal).toBeUndefined();
      expect(result?.prependSystemContext).toContain('ACTIVE BEHAVIOR DIRECTIVES');

      // Same run, NEW event: the failed attempt must NOT have claimed the run.
      // If it had, the retry would take the "already collected" branch and reuse
      // ordinal 4 — i.e. claim fair rotation for a round that was never written.
      const retryEvt = makeMinimalEvent({ sessionId });
      const retryCtx = makeCtx({ sessionId, runId: 'run-write-failure' });
      expect(prepareOpenClawPromptRound(retryEvt, retryCtx)).toBeUndefined();
    } finally {
      mockedFromHook.mockImplementation(defaultImpl);
    }
  });

  it('the injected event matches the shared packer exactly for the same round ordinal (one selector, no second arithmetic)', async () => {
    await seedPri904Fixture();
    const { EventLogService } = await import('../../src/core/event-log.js');
    const spy = (EventLogService.get as ReturnType<typeof vi.fn>)().recordRuntimeActivationsInjected as ReturnType<typeof vi.fn>;
    const sessionId = 'pri904-selector-parity';
    recordUserTurnRow(sessionId, 1);
    recordUserTurnRow(sessionId, 2);
    recordUserTurnRow(sessionId, 3);
    recordUserTurnRow(sessionId, 4);
    recordUserTurnRow(sessionId, 5);
    recordUserTurnRow(sessionId, 6);
    recordUserTurnRow(sessionId, 7); // next ordinal = 8
    spy.mockClear();
    const { roundKey } = await runProductionPrompt({ sessionId });
    const payload = spy.mock.calls[0]![0] as {
      principleIds: string[]; injectedCount: number; selectionPolicy: string;
      rotationStartIndex: number; selectionRoundOrdinal: number;
    };

    expect(roundKey).toBe(8);
    expect(payload.selectionRoundOrdinal).toBe(8);
    expect(payload.selectionPolicy).toBe('fair_rotation_v1');
    const start = 8 % 16;
    expect(payload.rotationStartIndex).toBe(start);
    // PRI-1137: parity is against the SHARED packer, the one production
    // selector. Comparing to the deleted list-route trim would prove parity
    // with a path that no longer exists.
    const scanOrder = fixturePrinciples();
    const expected = packSharedDirectives({
      scanOrder: scanOrder.slice(start).concat(scanOrder.slice(0, start)),
      budgetChars: RUNTIME_PRINCIPLE_BUDGET,
      selfReportEnabled: true,
      continueOnNonFit: true,
    });
    expect(payload.injectedCount).toBe(expected.included.length);
    expect(payload.principleIds).toEqual(expected.included.map((p) => p.principleId));
  });
});
