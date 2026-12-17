import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  getDefaultPdConfig,
} from '@principles/core/runtime';
import type { HostEvent } from '@principles/core/host';
import {
  ADAPTIVE_DECISION_INSUFFICIENT_QUESTION,
  candidateQuestionId,
} from '../src/adaptive-decision-protocol.js';
import {
  SessionPrincipleSelectionCoordinator,
  createProductionHostRuntime,
  type ActivePrinciplePromptResult,
  type AdaptiveSelectionModel,
} from '../src/index.js';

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

async function seedActivations(workspaceDir: string, count: number): Promise<string[]> {
  const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  const ids: string[] = [];
  try {
    const db = conn.getDb();
    const store = new SqliteActivationStateStore(conn);
    const insertArtifact = db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'principle', ?, ?, NULL, '[]', 'validated', ?, ?, ?)
    `);
    for (let i = 1; i <= count; i += 1) {
      const hex = String(i).padStart(12, '0');
      const pid = `11111111-1111-4111-8111-${hex}`;
      ids.push(pid);
      const artId = `art-${i}`;
      const actId = `act-${i}`;
      const at = new Date(Date.UTC(2026, 11, 17, 0, i, 0)).toISOString();
      insertArtifact.run(
        artId,
        `task-${i}`,
        pid,
        JSON.stringify({
          principleDraft: {
            title: `Rule ${i}`,
            statement: `Directive #${i}: always verify concrete invariant ${i} before proceeding with workspace mutations.`,
            applicability: [`Trigger scenario ${i}`],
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
    }
  } finally {
    conn.close();
  }
  return ids;
}

beforeEach(() => {
  process.env[TEST_API_KEY_ENV] = 'phase3-test-key';
});

afterEach(() => {
  delete process.env[TEST_API_KEY_ENV];
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle drain */ }
  }
});

describe('createProductionHostRuntime session-level async Decisions wiring (Phase 3)', () => {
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

    // Turn 1: 64K window → 2000-char budget (8 principles ~2600 chars → over budget).
    await runtime.dispatch(makePromptEvent('turn-1', '请帮我处理 Trigger scenario 7 相关的变更检查', 64_000));
    expect(observedPrompts).toHaveLength(1);
    const turn1 = observedPrompts[0]!;
    expect(turn1.tieredSelection?.mode).toBe('fallback_scan');
    expect(turn1.tieredSelection?.cacheLookup).toBe('cold_start');
    expect(turn1.tieredSelection?.refreshScheduled).toBe(true);
    expect(turn1.principleIds).toContain(alwaysOnPid);

    await coordinator.flush(workspaceDir, 'sess-wiring-1');
    expect(fetchCalls).toHaveLength(1);

    // Turn 2: short continuation ("继续") — zero new Decisions calls, uses cached scores.
    await runtime.dispatch(makePromptEvent('turn-2', '继续', 64_000));
    expect(observedPrompts).toHaveLength(2);
    const turn2 = observedPrompts[1]!;
    expect(turn2.tieredSelection?.mode).toBe('scored_tiered');
    expect(turn2.tieredSelection?.cacheLookup).toBe('hit_ok');
    expect(turn2.tieredSelection?.refreshScheduled).toBe(false);
    expect(turn2.tieredSelection?.refreshReason).toBe('short_continuation');
    expect(turn2.principleIds).toEqual([alwaysOnPid, targetPid]);
    expect(fetchCalls).toHaveLength(1);

    // Turn 3: under-budget (1M window → 31250 chars) — zero drops, zero Decisions calls.
    await runtime.dispatch(makePromptEvent('turn-3', '换一个全新的主题测试预算充足时的直通行为', 1_000_000));
    expect(observedPrompts).toHaveLength(3);
    const turn3 = observedPrompts[2]!;
    expect(turn3.tieredSelection?.mode).toBe('under_budget_passthrough');
    expect(turn3.tieredSelection?.refreshScheduled).toBe(false);
    expect(turn3.principleIds).toHaveLength(8);
    expect(fetchCalls).toHaveLength(1);
  });
});
