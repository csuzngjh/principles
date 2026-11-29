/**
 * PRI-1319 — read-only plugin turn store tests (real SQLite, temp workspace).
 *
 * Covers the store contract the SPEC requires: exact-session isolation,
 * inline vs excerpt text sources, retention-NULLed rows excluded,
 * source_missing vs query failure vs success-with-zero-rows distinction.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { hasPluginUserTurns, listPluginTurnTexts } from '../src/plugin-trajectory-turn-store.js';

let workspaceDir: string;

beforeAll(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'pd-plugin-turn-store-'));
  const stateDir = join(workspaceDir, '.state');
  await mkdir(stateDir, { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  applyTrajectorySchemaBase(db);
  // Two OpenClaw sessions; session A has inline + excerpt (blob-offloaded)
  // user turns and an assistant turn, session B is a different session that
  // must never leak into A's reads, and one retention-NULLed row.
  db.prepare(
    'INSERT INTO user_turns (session_id, turn_index, raw_text, raw_excerpt, correction_detected, created_at) VALUES (?,?,?,?,?,?)',
  ).run('sess-a', 0, 'Owner: 请不要动不动就停下来等确认。', null, 0, '2026-11-29T10:00:00.000Z');
  db.prepare(
    'INSERT INTO user_turns (session_id, turn_index, raw_text, blob_ref, raw_excerpt, correction_detected, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('sess-a', 1, null, 'blob-123', 'Owner: short excerpt of a large body', 1, '2026-11-29T10:01:00.000Z');
  db.prepare(
    'INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?,?,NULL,?)',
  ).run('sess-a', 2, '2026-11-29T10:02:00.000Z');
  db.prepare(
    'INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?,?,?,?)',
  ).run('sess-b', 0, 'Another session must never leak', '2026-11-29T10:03:00.000Z');
  db.prepare(
    'INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run('sess-a', 'run-1', 'test', 'test-model', null, 'Assistant reply text', '{}', '{}', '2026-11-29T10:01:30.000Z');
  db.close();
});

afterAll(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

describe('listPluginTurnTexts', () => {
  it('reads user turns inline and excerpt rows for the exact session', () => {
    const result = listPluginTurnTexts({ workspaceDir, kind: 'user_turn', sessionId: 'sess-a' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.turns).toHaveLength(2);
    expect(result.turns[0]).toMatchObject({ textSource: 'inline', correctionDetected: false, text: expect.stringContaining('不要动不动就停下来') });
    expect(result.turns[1]).toMatchObject({ textSource: 'excerpt', correctionDetected: true, text: expect.stringContaining('short excerpt') });
  });

  it('reads assistant turns from sanitized text', () => {
    const result = listPluginTurnTexts({ workspaceDir, kind: 'assistant_turn', sessionId: 'sess-a' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]?.text).toBe('Assistant reply text');
    expect(result.turns[0]?.textSource).toBe('excerpt');
  });

  it('never returns another session turns (exact session_id match)', () => {
    const result = listPluginTurnTexts({ workspaceDir, kind: 'user_turn', sessionId: 'sess-a' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.turns.every((turn) => !turn.text.includes('must never leak'))).toBe(true);
  });

  it('distinguishes success-with-zero-rows from source missing and query failure', () => {
    const empty = listPluginTurnTexts({ workspaceDir, kind: 'user_turn', sessionId: 'sess-unknown' });
    expect(empty).toEqual({ ok: true, turns: [] });

    const missing = listPluginTurnTexts({ workspaceDir: join(workspaceDir, 'no-such'), kind: 'user_turn', sessionId: 'sess-a' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.reason).toContain('source_missing');

    const broken = listPluginTurnTexts({
      workspaceDir,
      kind: 'user_turn',
      sessionId: 'sess-a',
      databaseFactory: (dbPath: string) => {
        // A factory handing back a handle whose table is missing simulates
        // a schema/query failure — the store must report ok:false.
        const raw = join(dbPath, '..', 'broken.db');
        writeFile(raw, '').catch(() => undefined);
        const db = new Database(raw);
        return db;
      },
    });
    expect(broken.ok).toBe(false);
    if (broken.ok) return;
    expect(broken.reason).toContain('query_failed');
  });
});

describe('hasPluginUserTurns', () => {
  it('reports presence for the exact session only', () => {
    expect(hasPluginUserTurns({ workspaceDir, sessionId: 'sess-a' })).toEqual({ ok: true, present: true });
    expect(hasPluginUserTurns({ workspaceDir, sessionId: 'sess-b' })).toEqual({ ok: true, present: true });
    expect(hasPluginUserTurns({ workspaceDir, sessionId: 'sess-unknown' })).toEqual({ ok: true, present: false });
  });

  it('fails loud when the store is missing (never present:false for infrastructure failure)', () => {
    const result = hasPluginUserTurns({ workspaceDir: join(workspaceDir, 'no-such'), sessionId: 'sess-a' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('source_missing');
  });
});
