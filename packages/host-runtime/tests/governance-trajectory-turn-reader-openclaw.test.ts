/**
 * PRI-1319 — governance trajectory turn reader: OpenClaw plugin-tables
 * fallback (audit B-2), host scoping, consent gating.
 *
 * The reader must:
 *   - serve the plugin's own user_turns/assistant_turns for OPENCLAW
 *     sessions when governance rows are absent (the audited gap);
 *   - prefer governance rows when the live capture did mirror the turn;
 *   - never serve openclaw rows for codex/workbuddy session reads;
 *   - return zero rows under blocked consent (fail-closed);
 *   - keep the legacy unscoped read exactly as before.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { createConsentLedgerSourceMaterialAuthorization } from '../src/source-material-authorization.js';
import { createGovernanceTrajectoryTurnReader } from '../src/governance-trajectory-turn-reader.js';

let workspaceDir: string;

function makeReader() {
  return createGovernanceTrajectoryTurnReader({
    workspaceDir,
    sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir),
  });
}

function grantConsent(decision: 'granted' | 'revoked' = 'granted'): void {
  for (const host of ['openclaw', 'codex', 'workbuddy'] as const) {
    const recorded = recordConversationIngestionConsent(workspaceDir, host, {
      decision,
      decidedVia: 'pd_codex_setup',
      decidedAt: new Date().toISOString(),
      disclosureVersion: 'g2b-2026-11-12',
    });
    if (!recorded.ok) throw new Error(recorded.reason);
  }
}

function insertPluginUserTurn(sessionId: string, text: string): void {
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  try {
    db.prepare(
      'INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?,?,?,?)',
    ).run(sessionId, 0, text, new Date().toISOString());
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'pd-governance-reader-oc-'));
  await mkdir(join(workspaceDir, '.state'), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  applyTrajectorySchemaBase(db);
  db.close();
  grantConsent();
});

afterAll(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

describe('openclaw plugin-tables fallback (audit B-2)', () => {
  it('reads sparse correction identities beyond the first page, scoped to session and current consent', () => {
    const db = new Database(resolveTrajectoryDbPath(workspaceDir));
    const session = 'sparse-turns';
    try {
      const insert = db.prepare(`INSERT INTO user_turns (session_id, turn_index, raw_text, created_at, references_assistant_turn_id)
        VALUES (?,?,?, ?,?)`);
      for (let i = 0; i < 205; i++) insert.run(session, i, 'old', '2026-12-01T01:00:00Z', null);
      db.prepare(`INSERT INTO assistant_turns (id,session_id,run_id,provider,model,sanitized_text,usage_json,empathy_signal_json,created_at)
        VALUES (806,?,'r','p','m','target','{}','{}','2026-12-01T02:00:00Z')`).run(session);
      insert.run(session, 333, 'correction', '2026-12-01T03:00:00Z', 806);
      insert.run(session, 334, 'later', '2026-12-01T04:00:00Z', 806);
    } finally { db.close(); }
    const reader = makeReader();
    const rows = reader.readOpenClawCorrection?.(session, 333, 806);
    expect(rows?.userTurns[0]).toMatchObject({ turnIndex: 333, referencesAssistantTurnId: 806 });
    expect(rows?.assistantTurns[0]?.sanitizedText).toBe('target');
    expect(reader.readOpenClawCorrection?.('other', 333, 806)?.assistantTurns).toEqual([]);
    grantConsent('revoked');
    try {
      expect(reader.readOpenClawCorrection?.(session, 333, 806)).toEqual({ userTurns: [], assistantTurns: [], sourceProvenanceReason: 'source_provenance_unavailable' });
    } finally { grantConsent(); }
  });

  it('serves plugin user_turns for an openclaw session when governance has no rows', () => {
    insertPluginUserTurn('oc-sess-1', 'Owner（原文）：不要停下来等待确认，自主完成。');
    const reader = makeReader();
    const turns = reader.listUserTurnsForSession('oc-sess-1', 'openclaw');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.rawExcerpt).toContain('不要停下来等待确认');
  });

  it('does NOT serve openclaw plugin rows when the host-scoped read names codex', () => {
    insertPluginUserTurn('shared-id-check', 'openclaw-only text');
    const reader = makeReader();
    expect(reader.listUserTurnsForSession('shared-id-check', 'codex')).toEqual([]);
    // Omitted hostKind (legacy unscoped read) also stays governance-only.
    expect(reader.listUserTurnsForSession('shared-id-check')).toEqual([]);
  });

  it('returns zero rows when openclaw consent is revoked (fail-closed, both surfaces)', () => {
    insertPluginUserTurn('oc-sess-revoke', 'text that must be withheld after revocation');
    grantConsent('revoked');
    try {
      const reader = makeReader();
      expect(reader.listUserTurnsForSession('oc-sess-revoke', 'openclaw')).toEqual([]);
    } finally {
      grantConsent();
    }
  });

  it('assistant turns fall back to the plugin store for openclaw sessions', () => {
    const db = new Database(resolveTrajectoryDbPath(workspaceDir));
    try {
      db.prepare(
        'INSERT INTO assistant_turns (session_id, run_id, provider, model, sanitized_text, usage_json, empathy_signal_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
      ).run('oc-sess-1', 'run-9', 'test', 'model-x', '助手回复正文', '{}', '{}', new Date().toISOString());
    } finally {
      db.close();
    }
    const reader = makeReader();
    const turns = reader.listAssistantTurns('oc-sess-1', 'openclaw');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.sanitizedText).toBe('助手回复正文');
  });
});

describe('governance rows keep precedence for openclaw (live capture)', () => {
  it('returns the governance-observed turn, not the plugin row, when both exist', () => {
    insertPluginUserTurn('oc-sess-2', 'plugin-table text');
    const ingested = ingestGovernanceObservations({
      workspaceDir,
      observations: [{
        hostKind: 'openclaw',
        rolloutIdentity: 'oc-sess-2',
        rootSessionId: 'oc-sess-2',
        hostTurnId: 'turn-1',
        kind: 'user_turn',
        logicalObservationKey: 'openclaw|oc-sess-2|turn-1|user',
        visibleText: 'governance captured text',
        source: 'live_hook',
        completeness: 'complete',
        observedAt: new Date().toISOString(),
      }],
    });
    if (!ingested.ok) throw new Error(ingested.reason);
    const reader = makeReader();
    const turns = reader.listUserTurnsForSession('oc-sess-2', 'openclaw');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.rawExcerpt).toBe('governance captured text');
  });

  it('exact-turn read hits the governance row for openclaw host turns', () => {
    const reader = makeReader();
    const exact = reader.listTurnTextsForHostTurnId?.('oc-sess-2', 'turn-1', 'openclaw');
    expect(exact?.userTurns).toHaveLength(1);
    expect(exact?.userTurns[0]?.rawExcerpt).toBe('governance captured text');
  });

  it('exact-turn read falls back to the plugin user_turns rowid identity', () => {
    // Find the rowid the plugin store assigned to oc-sess-1's turn.
    const db = new Database(resolveTrajectoryDbPath(workspaceDir), { readonly: true });
    const row = db.prepare('SELECT id FROM user_turns WHERE session_id = ? ORDER BY id ASC LIMIT 1').get('oc-sess-1') as { id: number };
    db.close();
    const reader = makeReader();
    const exact = reader.listTurnTextsForHostTurnId?.('oc-sess-1', `user-turn-row:${row.id}`, 'openclaw');
    expect(exact?.userTurns).toHaveLength(1);
    expect(exact?.userTurns[0]?.rawExcerpt).toContain('不要停下来等待确认');
  });
});

describe('legacy behavior unchanged (R01/R02 no regression)', () => {
  it('codex governance rows still serve through the unscoped read', () => {
    const ingested = ingestGovernanceObservations({
      workspaceDir,
      observations: [{
        hostKind: 'codex',
        rolloutIdentity: 'codex-sess-1',
        rootSessionId: 'codex-sess-1',
        hostTurnId: 't1',
        kind: 'user_turn',
        logicalObservationKey: 'codex|codex-sess-1|t1|user',
        visibleText: 'codex owner turn',
        source: 'live_hook',
        completeness: 'complete',
        observedAt: new Date().toISOString(),
      }],
    });
    if (!ingested.ok) throw new Error(ingested.reason);
    const reader = makeReader();
    expect(reader.listUserTurnsForSession('codex-sess-1')).toHaveLength(1);
    expect(reader.listUserTurnsForSession('codex-sess-1', 'codex')).toHaveLength(1);
  });
});
