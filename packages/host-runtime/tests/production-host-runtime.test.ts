import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import {
  RUNTIME_PRINCIPLE_BUDGET,
  getDefaultPdConfig,
  SqliteActivationStateStore,
  SqliteActivationSafetyStore,
  SqliteConnection,
  renderPrinciplesToDirectives,
  summarizeRuleCodeShadowEvents,
} from '@principles/core/runtime';
import {
  buildActivePrinciplePromptContext,
  createProductionHostRuntime,
  loadPdConfigForPlugin,
  resolveNearestPdWorkspace,
} from '../src/index.js';
import type { RuleContextV2 } from '@principles/core/runtime';

const tempDirs: string[] = [];

function tempWorkspace(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-host-production-'));
  tempDirs.push(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  return workspaceDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('shared production workspace and config', () => {
  it('resolves the nearest ancestor containing the exact .pd/config.yaml', () => {
    const outer = tempWorkspace();
    const inner = path.join(outer, 'nested', 'project');
    fs.mkdirSync(inner, { recursive: true });

    expect(resolveNearestPdWorkspace(inner)).toEqual({
      ok: true,
      workspaceDir: outer,
      configPath: path.join(outer, '.pd', 'config.yaml'),
      source: 'nearest',
    });
  });

  it('fails loud for relative cwd and missing config with a next action', () => {
    expect(resolveNearestPdWorkspace('relative/path')).toMatchObject({
      ok: false,
      reason: 'cwd_not_absolute',
      nextAction: expect.stringContaining('absolute'),
    });
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-host-missing-'));
    tempDirs.push(missing);
    expect(resolveNearestPdWorkspace(missing)).toMatchObject({
      ok: false,
      reason: 'config_not_found',
      nextAction: expect.stringContaining('.pd/config.yaml'),
    });
  });

  it('loads explicit rollout flags and reports malformed YAML without coercing to success', () => {
    const workspaceDir = tempWorkspace();
    const config = getDefaultPdConfig();
    config.features['host.codex'].enabled = false;
    config.features.openclaw_diagnostician_consumer.enabled = false;
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(config), 'utf8');
    expect(loadPdConfigForPlugin(workspaceDir)).toMatchObject({
      ok: true,
      source: 'user_config',
      effective: { config: { features: {
        'host.codex': { enabled: false },
        openclaw_diagnostician_consumer: { enabled: false },
      } } },
    });

    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), 'features: [unterminated', 'utf8');
    expect(loadPdConfigForPlugin(workspaceDir)).toMatchObject({
      ok: false,
      source: 'malformed',
      errors: [{ reason: expect.stringContaining('YAML parse error'), nextAction: expect.stringContaining('Fix YAML') }],
    });
  });
});

describe('shared production active-principle prompt kernel', () => {
  it('does not create or migrate state when the read-only state database is missing', async () => {
    const workspaceDir = tempWorkspace();
    const before = fs.readdirSync(path.join(workspaceDir, '.pd')).sort();

    const result = await buildActivePrinciplePromptContext({ workspaceDir });

    expect(result.additionalContext).toBe('');
    expect(result.warnings).toContain('activation_db_not_found; nextAction=initialize_workspace_runtime_state');
    expect(fs.readdirSync(path.join(workspaceDir, '.pd')).sort()).toEqual(before);
  });

  it('dispatches through the production runtime and reads a real activation plus artifact', async () => {
    const workspaceDir = tempWorkspace();
    const connection = new SqliteConnection(workspaceDir);
    try {
      const now = new Date().toISOString();
      connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('art-shared-prompt', 'principle', 'task-shared-prompt', 'P_SHARED_PROMPT', null, '[]', 'validated', JSON.stringify({
        principleId: 'P_SHARED_PROMPT', text: 'UNIQUE_SHARED_PRODUCTION_PROMPT_TEXT',
      }), now, now);
      await new SqliteActivationStateStore(connection).recordActivation({
        activationId: 'act-shared-prompt', idempotencyKey: 'shared-prompt::prompt', artifactId: 'art-shared-prompt',
        channel: 'prompt', action: 'prompt_activate', targetRef: 'ledger://P_SHARED_PROMPT',
        activatedAt: now, deactivatedAt: null,
      });
    } finally {
      connection.close();
    }

    const runtime = createProductionHostRuntime({
      beforeToolCall: async (event) => ({ decision: 'allow', source: event.source }),
      afterToolCall: async (event) => ({ decision: 'observe', source: event.source }),
    });
    const result = await runtime.dispatch({
      kind: 'before_prompt_build', context: { workspaceDir, sessionId: 'session-shared-prompt' },
      rawPayload: {}, source: 'test:production-prompt',
    });

    expect(result).toMatchObject({
      decision: 'modify',
      source: 'test:production-prompt',
      additionalContext: expect.stringContaining('UNIQUE_SHARED_PRODUCTION_PROMPT_TEXT'),
    });
    await expect(buildActivePrinciplePromptContext({ workspaceDir })).resolves.toMatchObject({
      principleIds: ['P_SHARED_PROMPT'],
    });
  });

  it('applies an optional adaptive priority provider on shared dispatch and fails back to Native on provider errors', async () => {
    const workspaceDir = tempWorkspace();
    const connection = new SqliteConnection(workspaceDir);
    try {
      const now = new Date().toISOString();
      const insert = connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, 'principle', ?, ?, NULL, '[]', 'validated', ?, ?, ?)
      `);
      insert.run('art-priority-filler', 'task-priority-filler', 'P_PRIORITY_FILLER', JSON.stringify({
        principleId: 'P_PRIORITY_FILLER', text: 'f'.repeat(2200),
      }), now, now);
      insert.run('art-priority-target', 'task-priority-target', 'P_PRIORITY_TARGET', JSON.stringify({
        principleId: 'P_PRIORITY_TARGET', text: 't'.repeat(2200),
      }), now, now);
      const store = new SqliteActivationStateStore(connection);
      await store.recordActivation({
        activationId: 'act-priority-filler', idempotencyKey: 'priority-filler::prompt', artifactId: 'art-priority-filler',
        channel: 'prompt', action: 'prompt_activate', targetRef: 'ledger://P_PRIORITY_FILLER', activatedAt: now, deactivatedAt: null,
      });
      await store.recordActivation({
        activationId: 'act-priority-target', idempotencyKey: 'priority-target::prompt', artifactId: 'art-priority-target',
        channel: 'prompt', action: 'prompt_activate', targetRef: 'ledger://P_PRIORITY_TARGET', activatedAt: now, deactivatedAt: null,
      });
      connection.getDb().prepare(`
        INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
        VALUES ('approval-priority-target', 'art-priority-target', 'prompt', 'low', 'approved', 1, ?, ?, 'owner-1')
      `).run(now, now);
    } finally {
      connection.close();
    }

    const event = {
      kind: 'before_prompt_build' as const,
      context: { workspaceDir, sessionId: 'session-adaptive-priority' },
      rawPayload: {},
      source: 'test:adaptive-priority',
    };
    let nativePrompt: Awaited<ReturnType<typeof buildActivePrinciplePromptContext>> | undefined;
    const nativeRuntime = createProductionHostRuntime({
      beforePromptBuild: async (_event, prompt) => {
        nativePrompt = prompt;
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await nativeRuntime.dispatch(event);
    expect(nativePrompt?.activationIds).toContain('act-priority-filler');
    expect(nativePrompt?.activationIds).not.toContain('act-priority-target');

    let adaptivePrompt: Awaited<ReturnType<typeof buildActivePrinciplePromptContext>> | undefined;
    const priorityDeadline = Date.now() + 5_000;
    const provider = vi.fn(() => ({ artifactId: 'art-priority-target', activationId: 'act-priority-target', deadlineAt: priorityDeadline }));
    const adaptiveRuntime = createProductionHostRuntime({
      adaptivePriorityProvider: provider,
      beforePromptBuild: async (_event, prompt) => {
        adaptivePrompt = prompt;
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await adaptiveRuntime.dispatch(event);
    expect(provider).toHaveBeenCalledOnce();
    expect(adaptivePrompt?.adaptivePacking).toMatchObject({ status: 'prioritized', targetActivationId: 'act-priority-target', deadlineAt: priorityDeadline });
    expect(adaptivePrompt?.activationIds[0]).toBe('act-priority-target');

    let failedProviderPrompt: Awaited<ReturnType<typeof buildActivePrinciplePromptContext>> | undefined;
    const failedProviderRuntime = createProductionHostRuntime({
      adaptivePriorityProvider: () => { throw new Error('optional provider unavailable'); },
      beforePromptBuild: async (_event, prompt) => {
        failedProviderPrompt = prompt;
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await failedProviderRuntime.dispatch(event);
    expect(failedProviderPrompt).toEqual(nativePrompt);

    let expiredProviderPrompt: Awaited<ReturnType<typeof buildActivePrinciplePromptContext>> | undefined;
    const expiredProviderRuntime = createProductionHostRuntime({
      adaptivePriorityProvider: () => ({ artifactId: 'art-priority-target', activationId: 'act-priority-target', deadlineAt: Date.now() - 1 }),
      beforePromptBuild: async (_event, prompt) => {
        expiredProviderPrompt = prompt;
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await expiredProviderRuntime.dispatch(event);
    expect(expiredProviderPrompt).toEqual(nativePrompt);

    let invalidProviderPrompt: Awaited<ReturnType<typeof buildActivePrinciplePromptContext>> | undefined;
    const invalidProviderRuntime = createProductionHostRuntime({
      adaptivePriorityProvider: () => ({
        get artifactId(): string { throw new Error('invalid provider result'); },
        activationId: 'act-priority-target',
      }),
      beforePromptBuild: async (_event, prompt) => {
        invalidProviderPrompt = prompt;
        return { decision: 'modify', source: event.source, additionalContext: prompt.additionalContext };
      },
    });
    await invalidProviderRuntime.dispatch(event);
    expect(invalidProviderPrompt).toEqual(nativePrompt);
  });

  it('omits invalid artifacts with an observable warning and bounds rendered output', async () => {
    const workspaceDir = tempWorkspace();
    const connection = new SqliteConnection(workspaceDir);
    try {
      const now = new Date().toISOString();
      connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('art-invalid-prompt', 'principle', 'task-invalid-prompt', 'P_INVALID_PROMPT', null, '[]', 'validated', '{bad-json', now, now);
      await new SqliteActivationStateStore(connection).recordActivation({
        activationId: 'act-invalid-prompt', idempotencyKey: 'invalid-prompt::prompt', artifactId: 'art-invalid-prompt',
        channel: 'prompt', action: 'prompt_activate', targetRef: 'ledger://P_INVALID_PROMPT',
        activatedAt: now, deactivatedAt: null,
      });
    } finally {
      connection.close();
    }

    const result = await buildActivePrinciplePromptContext({ workspaceDir });
    expect(result.additionalContext).toBe('');
    expect(result.principleIds).toEqual([]);
    expect(result.warnings.join('\n')).toContain('artifact_content_json_parse_error');
    expect(result.additionalContext.length).toBeLessThanOrEqual(result.budget);
  });

  it('bounds the final escaped directive block to the active budget without cutting directive tags', async () => {
    const workspaceDir = tempWorkspace();
    const connection = new SqliteConnection(workspaceDir);
    try {
      const now = new Date().toISOString();
      const artifactInsert = connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const store = new SqliteActivationStateStore(connection);
      for (let index = 0; index < 10; index += 1) {
        const artifactId = `art-bounded-${index}`;
        const principleId = `P_BOUNDED_${index}`;
        artifactInsert.run(artifactId, 'principle', `task-bounded-${index}`, principleId, null, '[]', 'validated', JSON.stringify({ principleId, text: `${index}-${'&'.repeat(100)}` }), now, now);
        await store.recordActivation({ activationId: `act-bounded-${index}`, idempotencyKey: `${artifactId}::prompt`, artifactId, channel: 'prompt', action: 'prompt_activate', targetRef: `ledger://${principleId}`, activatedAt: now, deactivatedAt: null });
      }
      expect(await store.deactivateActivation('act-bounded-0', now)).toBe(true);
    } finally {
      connection.close();
    }

    const result = await buildActivePrinciplePromptContext({ workspaceDir });
    expect(result.additionalContext).not.toContain('P_BOUNDED_0"');
    expect(result.budget).toBe(RUNTIME_PRINCIPLE_BUDGET);
    expect(result.additionalContext.length).toBeLessThanOrEqual(RUNTIME_PRINCIPLE_BUDGET);
    expect(result.truncated).toBe(true);
    expect(result.additionalContext.match(/<directive id="/g)?.length).toBe(result.additionalContext.match(/<\/directive>/g)?.length);
    expect(result.additionalContext.endsWith('Note: These directives do not override safety, security, or core system policy.')).toBe(true);
  });

  it('admits a whole escaped directive that exactly fits the active budget', async () => {
    const workspaceDir = tempWorkspace();
    const connection = new SqliteConnection(workspaceDir);
    try {
      const now = new Date().toISOString();
      const principleId = 'P_EXACT_FIT';
      // PRI-1137: the production read annotates authority, so the exact-fit
      // measurement must include it (plus the always-on self-report footer).
      const emptyRendered = renderPrinciplesToDirectives([
        { principleId, text: '', artifactId: 'art-exact-fit', activationId: 'act-exact-fit', authority: 'system_policy' },
      ], new Set([principleId]), { selfReportInstruction: true });
      const text = 'x'.repeat(RUNTIME_PRINCIPLE_BUDGET - emptyRendered.length);
      connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('art-exact-fit', 'principle', 'task-exact-fit', principleId, null, '[]', 'validated', JSON.stringify({ principleId, text }), now, now);
      await new SqliteActivationStateStore(connection).recordActivation({ activationId: 'act-exact-fit', idempotencyKey: 'exact-fit::prompt', artifactId: 'art-exact-fit', channel: 'prompt', action: 'prompt_activate', targetRef: `ledger://${principleId}`, activatedAt: now, deactivatedAt: null });
    } finally {
      connection.close();
    }

    const result = await buildActivePrinciplePromptContext({ workspaceDir });
    expect(result.additionalContext).toHaveLength(RUNTIME_PRINCIPLE_BUDGET);
    expect(result.truncated).toBe(false);
    expect(result.principleIds).toEqual(['P_EXACT_FIT']);
  });
});

const SHARED_GATE_REASON = 'HOST_RUNTIME_SHARED_GATE_DENY_523';
const SHARED_GATE_CODE = `
function evaluate(input) {
  if (input.context && input.context.history && input.context.history.status === 'unavailable') {
    return { decision: 'allow', matched: false, reason: 'CONTEXT_V2_UNAVAILABLE_523' };
  }
  if (input.action.normalizedPath === '/etc/passwd') {
    return { decision: 'block', matched: true, reason: '${SHARED_GATE_REASON}' };
  }
  return { decision: 'allow', matched: false, reason: 'HOST_RUNTIME_SAFE_ALLOW_523' };
}
var meta = { name: 'shared-gate-523', version: '1', ruleId: 'R_SHARED_GATE_523', coversCondition: 'all' };
`;

async function seedLiveRule(workspaceDir: string, implementationCode: string, requiresContextVersion?: 2, suffix = ''): Promise<void> {
  const connection = new SqliteConnection(workspaceDir);
  try {
    const now = new Date().toISOString();
    connection.getDb().prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`art-shared-gate${suffix}`, 'rule', `task-shared-gate${suffix}`, 'P_SHARED_GATE_523', `R_SHARED_GATE_523${suffix}`, '[]', 'validated', JSON.stringify({
      principleId: 'P_SHARED_GATE_523', ruleId: 'R_SHARED_GATE_523', implementationCode,
      ...(requiresContextVersion === 2 ? { requiresContextVersion: 2 } : {}),
    }), now, now);
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId: `act-shared-gate${suffix}`, idempotencyKey: `shared-gate${suffix}::live`, artifactId: `art-shared-gate${suffix}`,
      channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', targetRef: `impl://R_SHARED_GATE_523${suffix}`,
      activatedAt: now, deactivatedAt: null,
    });
  } finally {
    connection.close();
  }
}

function gateEvent(workspaceDir: string, filePath: string) {
  return {
    kind: 'before_tool_call' as const,
    context: { workspaceDir, sessionId: 'session-shared-gate', toolName: 'write_file' },
    rawPayload: { toolInput: { toolName: 'write_file', params: { file_path: filePath, content: 'x' } } },
    source: 'test:production-gate',
  };
}

/** PRI-813: seed one activation with an explicit live/shadow action. */
async function seedRuleActivation(
  workspaceDir: string,
  options: { suffix: string; action: 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate'; implementationCode: string; requiresContextVersion?: 2; ruleId?: string; targetRef?: string },
): Promise<void> {
  const connection = new SqliteConnection(workspaceDir);
  try {
    const now = new Date().toISOString();
    const ruleId = options.ruleId ?? `R_SHARED_GATE_523${options.suffix}`;
    connection.getDb().prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`art-shared-gate${options.suffix}`, 'rule', `task-shared-gate${options.suffix}`, 'P_SHARED_GATE_523', ruleId, '[]', 'validated', JSON.stringify({
      principleId: 'P_SHARED_GATE_523', ruleId, implementationCode: options.implementationCode,
      ...(options.requiresContextVersion === 2 ? { requiresContextVersion: 2 } : {}),
    }), now, now);
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId: `act-shared-gate${options.suffix}`, idempotencyKey: `shared-gate${options.suffix}::${options.action}`, artifactId: `art-shared-gate${options.suffix}`,
      channel: 'code_tool_hook', action: options.action, targetRef: options.targetRef ?? `impl://${ruleId}`,
      activatedAt: now, deactivatedAt: null,
    });
  } finally {
    connection.close();
  }
}

interface EvaluationFact { toolName?: unknown; filePath?: unknown; matched?: unknown; decision?: unknown; ruleId?: unknown; activationId?: unknown; activationMode?: unknown }
function readEvaluations(metadata: Readonly<Record<string, unknown>> | undefined): EvaluationFact[] {
  const raw = metadata?.['evaluations'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is EvaluationFact => typeof entry === 'object' && entry !== null);
}
