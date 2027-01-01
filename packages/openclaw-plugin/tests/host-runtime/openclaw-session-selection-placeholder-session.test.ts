import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteActivationStateStore, SqliteConnection, getDefaultPdConfig } from '@principles/core/runtime';
import {
  SessionPrincipleSelectionCoordinator,
  type ActivePrinciplePromptResult,
  type AdaptiveSelectionModel,
} from '@principles/host-runtime';
import { createOpenClawHostRuntime } from '../../src/host-runtime/openclaw-host-runtime.js';
import * as trajectoryDatabase from '@principles/host-runtime/workspace-database';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

/**
 * PR #3108 review fix 4 at the host boundary that PRODUCES the sentinel: the
 * OpenClaw adapter maps an unbound `context.sessionId` to
 * `openclaw:session-unavailable`. With session selection opted in, that
 * sentinel must not become a cache key shared by every unbound conversation.
 */

const TEST_API_KEY_ENV = 'PD_TEST_OC_PHASE3_DECISIONS_KEY';
const TEST_MODEL: AdaptiveSelectionModel = {
  endpoint: 'https://openrouter.ai/api/alpha/decisions',
  model: 'respan/span-02',
  apiKeyEnv: TEST_API_KEY_ENV,
  provider: 'Respan',
};

const SKIP_WARNING = 'session_selection_skipped: session_id_unavailable; nextAction=pass_a_real_session_id';

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-session-sentinel-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  return dir;
}

/** Eight ~330-char directives: over the 2000-char budget, so the opt-in would really select. */
async function seedEightActivations(workspaceDir: string): Promise<void> {
  const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  try {
    const db = conn.getDb();
    const store = new SqliteActivationStateStore(conn);
    const insertArtifact = db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'principle', ?, ?, NULL, '[]', 'validated', ?, ?, ?)
    `);
    for (let i = 1; i <= 8; i += 1) {
      const pid = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
      const artId = `art-${i}`;
      const at = new Date(Date.UTC(2026, 11, 17, 0, i, 0)).toISOString();
      insertArtifact.run(
        artId,
        `task-${i}`,
        pid,
        JSON.stringify({
          principleDraft: {
            title: `Rule ${i}`,
            statement: `Directive #${i}: always verify concrete invariant ${i} before proceeding with workspace mutations.`,
          },
        }),
        at,
        at,
      );
      await store.recordActivation({
        activationId: `act-${i}`,
        idempotencyKey: `${artId}::prompt`,
        artifactId: artId,
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: `ledger://${pid}`,
        activatedAt: at,
        deactivatedAt: null,
      });
    }
  } finally {
    conn.close();
  }
}

beforeEach(() => {
  process.env[TEST_API_KEY_ENV] = 'oc-phase3-test-key';
});

afterEach(() => {
  delete process.env[TEST_API_KEY_ENV];
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle drain */ }
  }
});

describe('OpenClawHostRuntime — an unbound session never keys the session selection cache', () => {
  it('reads recent tools only for an active local scorer via read-only zero-wait SQLite', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedEightActivations(workspaceDir);
    const target = '22222222-2222-4222-8222-000000000008';
    const legacyTarget = '22222222-2222-4222-8222-000000000007';
    const otherHostTarget = '22222222-2222-4222-8222-000000000006';
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    try {
      const now = new Date().toISOString();
      const insert = conn.getDb().prepare("INSERT INTO principles(id,trigger_pattern,status,created_at,updated_at) VALUES (?, ?, 'active', ?, ?)");
      insert.run(target, 'tool:kubectl', now, now);
      insert.run(legacyTarget, 'tool:psql', now, now);
      insert.run(otherHostTarget, 'tool:git', now, now);
    } finally { conn.close(); }

    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
    const writer = trajectoryDatabase.openWorkspaceTrajectoryDatabase(workspaceDir);
    writer.exec('CREATE TABLE tool_calls(id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, host_kind TEXT)');
    const insert = writer.prepare('INSERT INTO tool_calls(session_id,tool_name,host_kind) VALUES (?,?,?)');
    insert.run('same-session', 'kubectl', 'openclaw');
    insert.run('same-session', 'psql', null); // legacy OpenClaw writer
    insert.run('other-session', 'git', 'openclaw');
    // Filter before LIMIT: newer collisions must not crowd out native and legacy records.
    for (let i = 0; i < 6; i += 1) {
      insert.run('same-session', 'git', i % 2 ? 'codex' : 'workbuddy');
    }
    const spy = vi.spyOn(trajectoryDatabase, 'openWorkspaceTrajectoryDatabase');
    try {
      writer.exec('BEGIN IMMEDIATE');
      const observed: ActivePrinciplePromptResult[] = [];
      const host = createOpenClawHostRuntime({
        async beforePromptBuild(_event, _ctx, prompt) { observed.push(prompt); },
      });
      const native = { prompt: '执行检查', currentUserMessage: '执行检查', currentUserMessageId: 'm1', messages: [] };
      const ctx = { workspaceDir, sessionId: 'same-session', runId: 'r1', contextTokenBudget: 200_000, contextWindowSource: 'model' as const };
      await host.dispatchBeforePromptBuild(native, ctx);
      // The default symbolic selector uses the same lexical/tool relevance
      // admission even for a small corpus. Verify both actual evidence scope
      // and the one bounded read, not simply that the adapter made a call.
      expect(spy).toHaveBeenCalledExactlyOnceWith(workspaceDir, { readonly: true, fileMustExist: true, busyTimeoutMs: 0 });
      expect(observed.at(-1)?.principleIds).toHaveLength(2);
      expect(observed.at(-1)?.principleIds).toEqual(expect.arrayContaining([target, legacyTarget]));
      expect(observed.at(-1)?.principleIds).not.toContain(otherHostTarget);
      expect(observed.at(-1)?.tieredSelection?.scorerBackend).toBe('local_symbolic');
      spy.mockClear();
      fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump({
        ...getDefaultPdConfig(), sessionSelection: { enabled: false, backend: 'local_lexical' },
      }));
      await host.dispatchBeforePromptBuild(native, ctx);
      expect(spy).not.toHaveBeenCalled();
      fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump({
        ...getDefaultPdConfig(), sessionSelection: { enabled: true, backend: 'local_lexical' },
      }));
      await host.dispatchBeforePromptBuild(native, ctx);
      expect(spy).toHaveBeenCalledExactlyOnceWith(workspaceDir, { readonly: true, fileMustExist: true, busyTimeoutMs: 0 });
      expect(observed.at(-1)?.principleIds).toHaveLength(2);
      expect(observed.at(-1)?.principleIds).toEqual(expect.arrayContaining([target, legacyTarget]));
      expect(observed.at(-1)?.principleIds).not.toContain(otherHostTarget);
      expect(observed.at(-1)?.tieredSelection?.scorerBackend).toBe('local_lexical');
      // The existing writer's transaction remains intact: prompt evidence did no DDL or writes.
      expect(writer.inTransaction).toBe(true);
    } finally {
      spy.mockRestore();
      if (writer.inTransaction) writer.exec('ROLLBACK');
      writer.close();
    }
  });

  it('turns a missing context.sessionId into the sentinel, skips tiered selection, and injects the ordinary pack', async () => {
    const workspaceDir = makeTempWorkspace();
    await seedEightActivations(workspaceDir);

    // The host's model facts resolve the budget to 2000 chars (40K window under model_aware_v3), so 8 directives overflow.
    const hostContext = { workspaceDir, contextTokenBudget: 40_000, contextWindowSource: 'model' as const };

    const baselinePrompts: ActivePrinciplePromptResult[] = [];
    await createOpenClawHostRuntime({
      async beforePromptBuild(_event, _ctx, prompt) { baselinePrompts.push(prompt); },
    }).dispatchBeforePromptBuild(
      { prompt: '请帮我处理 Trigger scenario 7 相关的变更检查', messages: [] },
      hostContext,
    );
    const baseline = baselinePrompts[0]!;
    expect(baseline.truncated).toBe(true);

    const fetchImpl = vi.fn(async () => new Response('upstream error', { status: 500 }));
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const observed: ActivePrinciplePromptResult[] = [];
    const hostRuntime = createOpenClawHostRuntime({
      sessionSelection: { coordinator, model: TEST_MODEL, fetchImpl },
      async beforePromptBuild(_event, _ctx, prompt) { observed.push(prompt); },
    });

    // Two unrelated conversations, neither bound to a session id.
    const prompts = [
      '请帮我处理 Trigger scenario 7 相关的变更检查',
      '另一个完全不同主题的对话内容，用于验证会话之间不会共用缓存',
    ];
    for (const prompt of prompts) {
      await hostRuntime.dispatchBeforePromptBuild({ prompt, messages: [] }, hostContext);
    }

    expect(observed).toHaveLength(prompts.length);
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const result of observed) {
      expect(result.tieredSelection).toBeUndefined();
      // Everything but the warnings is strictly the ordinary pack; warnings = baseline + the skip reason.
      const { warnings, ...rest } = result;
      const { warnings: baselineWarnings, ...baselineRest } = baseline;
      expect(rest).toEqual(baselineRest);
      expect([...warnings].sort()).toEqual([...baselineWarnings, SKIP_WARNING].sort());
    }
  });
});
