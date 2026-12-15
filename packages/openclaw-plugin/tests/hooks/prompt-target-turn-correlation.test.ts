/**
 * Production incident 2026-12-15 — embedded OpenClaw run→turn correlation.
 *
 * The embedded runtime's before_prompt_build event carries NO
 * currentUserMessage/currentUserMessageId and no byte-exact final user
 * message in `messages` (the installed runner passes only {prompt, messages}
 * with prepared history). The byte-exact proof in
 * resolveOriginalUserMessageForTargetEvidence legitimately declines — but
 * before the fix, captureOpenclawTargetTurnForRun then returned WITHOUT
 * registering the run→turn correlation, even though detectSync had just
 * persisted this run's exact user_turns row. Every MCP-submitted pain of the
 * run wedged into waiting_for_receipt with no exit (the read side already
 * supported the `user-turn-row:<rowid>` fallback identity — the write side
 * never produced it).
 *
 * These tests drive the REAL prepareOpenClawPromptRound against a REAL
 * workspace/trajectory store and assert the correlation write side:
 *   - embedded shape → correlation registered as user-turn-row:<rowid>,
 *     pointing at the row THIS invocation persisted;
 *   - byte-exact host shape → existing governance capture + correlation
 *     behavior preserved;
 *   - unauthorized capture → nothing registered (fail-closed gate intact).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { recordConversationIngestionConsent } from '@principles/host-runtime';
import { prepareOpenClawPromptRound, resetPromptStateForTest } from '../../src/hooks/prompt.js';
import {
  clearOpenclawRunTurnCorrelationsForTest,
  resolveOpenclawRunTurnCorrelation,
} from '../../src/hooks/openclaw-run-turn-correlation.js';
import { primeOpenclawTestDatabases } from '../test-utils.js';

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));

const dirs: string[] = [];

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-target-turn-corr-'));
  primeOpenclawTestDatabases(root);
  dirs.push(root);
  return root;
}

function grantCapture(workspaceDir: string): void {
  const consent = recordConversationIngestionConsent(workspaceDir, 'openclaw', {
    decision: 'granted',
    decidedVia: 'owner_directive',
    disclosureVersion: 'test-v1',
    evidenceRef: 'prompt-target-turn-correlation',
  });
  expect(consent.ok).toBe(true);
}

const PLUGIN_ENTRY = { hooks: { allowConversationAccess: true } };

function makeCtx(workspaceDir: string, sessionId: string, runId: string) {
  return {
    workspaceDir,
    sessionId,
    trigger: 'user',
    runId,
    api: {
      pluginEntry: PLUGIN_ENTRY,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    },
  } as never;
}

function userTurnRows(workspaceDir: string, sessionId: string): { id: number; raw_text: string }[] {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return db.prepare('SELECT id, raw_text FROM user_turns WHERE session_id = ? ORDER BY id').all(sessionId) as { id: number; raw_text: string }[];
  } finally {
    db.close();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPromptStateForTest();
  clearOpenclawRunTurnCorrelationsForTest();
});

afterEach(() => {
  resetPromptStateForTest();
  clearOpenclawRunTurnCorrelationsForTest();
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* Windows handle cleanup is best-effort */ }
  }
});

describe('captureOpenclawTargetTurnForRun — embedded OpenClaw correlation registration', () => {
  it('registers user-turn-row:<rowid> correlation when the byte-exact proof declines (embedded shape)', () => {
    const ws = workspace();
    grantCapture(ws);
    const sessionId = 'sess-embedded-1';
    const runId = 'run-embedded-1';
    const ownerText = '为什么你没有使用项目要求的PR模板';

    // Embedded shape: no currentUserMessage/currentUserMessageId, and the
    // messages snapshot cannot byte-prove the turn (empty prepared history).
    prepareOpenClawPromptRound(
      { prompt: ownerText, messages: [] } as never,
      makeCtx(ws, sessionId, runId),
    );

    const rows = userTurnRows(ws, sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.raw_text).toBe(ownerText);
    const correlated = resolveOpenclawRunTurnCorrelation({
      workspaceDir: ws,
      sessionId,
      runId,
      consume: false,
    });
    expect(correlated).toBe(`user-turn-row:${rows[0]?.id}`);
  });

  it('registers the fallback rowid even when a foreign trailing message breaks byte-equality', () => {
    const ws = workspace();
    grantCapture(ws);
    const sessionId = 'sess-embedded-2';
    const runId = 'run-embedded-2';
    const ownerText = '我没看懂你刚才的汇报';

    // The snapshot's last entry is NOT the admitted user turn (an assistant
    // or tool message trails it in prepared history) — the proof must
    // decline, yet the correlation still binds this run's own row.
    prepareOpenClawPromptRound(
      {
        prompt: ownerText,
        messages: [
          { role: 'user', content: ownerText },
          { role: 'assistant', content: 'intermediate host-composed message' },
        ],
      } as never,
      makeCtx(ws, sessionId, runId),
    );

    const rows = userTurnRows(ws, sessionId);
    expect(rows).toHaveLength(1);
    expect(resolveOpenclawRunTurnCorrelation({
      workspaceDir: ws,
      sessionId,
      runId,
      consume: false,
    })).toBe(`user-turn-row:${rows[0]?.id}`);
  });

  it('preserves governance capture + correlation when the byte-exact proof succeeds', () => {
    const ws = workspace();
    grantCapture(ws);
    const sessionId = 'sess-native-1';
    const runId = 'run-native-1';
    const ownerText = 'explicit host admission text';

    prepareOpenClawPromptRound(
      {
        prompt: ownerText,
        currentUserMessage: ownerText,
        currentUserMessageId: 'native-msg-1',
        messages: [{ role: 'user', content: ownerText }],
      } as never,
      makeCtx(ws, sessionId, runId),
    );

    expect(resolveOpenclawRunTurnCorrelation({
      workspaceDir: ws,
      sessionId,
      runId,
      consume: false,
    })).toBe('native-msg-1');
  });

  it('registers nothing when capture is unauthorized (fail-closed gate intact)', () => {
    const ws = workspace();
    // No consent grant — capture authorization must fail closed.
    const sessionId = 'sess-denied-1';
    const runId = 'run-denied-1';

    prepareOpenClawPromptRound(
      { prompt: ' owner text never captured ', messages: [] } as never,
      makeCtx(ws, sessionId, runId),
    );

    expect(resolveOpenclawRunTurnCorrelation({
      workspaceDir: ws,
      sessionId,
      runId,
      consume: false,
    })).toBeUndefined();
  });
});
