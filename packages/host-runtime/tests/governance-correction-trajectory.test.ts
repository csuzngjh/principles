import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { openGovernanceCorrectionTrajectory, recordConversationIngestionConsent, ensureGovernanceSchema, recordCueFeedback, CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID } from '../src/index.js';

import { withCurrentConversationConsentGeneration } from '../src/conversation-ingestion/consent.js';
import { recordSampledCorrectionMissCandidate, readActiveCueFeedbackStats } from '../src/cue-feedback.js';
import { assignCueIdentities } from '../src/cue-state.js';

const roots: string[] = [];
const time = (n: number) => new Date(Date.UTC(2026, 10, 10, 10, n)).toISOString();

function fixture(): { workspaceDir: string; dbPath: string } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-governed-corrections-'));
  roots.push(workspaceDir);
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  return { workspaceDir, dbPath };
}

function consent(workspaceDir: string, decision: 'granted' | 'revoked'): void {
  expect(recordConversationIngestionConsent(workspaceDir, 'codex', {
    decision, decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'authorized-reader-test',
  }).ok).toBe(true);
}

function seed(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    ensureGovernanceSchema(db);
    const insertRollout = db.prepare('INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    const insert = db.prepare(`
      INSERT INTO governance_observations (
        rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key,
        source_order, visible_text, source, completeness, retention_class, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'test-fixture', ?, ?, ?)
    `);
    for (const host of ['codex', 'workbuddy']) {
      for (const session of ['same-rollout', 'other-rollout']) {
        const row = insertRollout.run(host, session, 'shared-parent', time(1), time(1));
        const add = (order: number, visibleText: string | null, completeness: string, retention: string, kind = 'user_turn') => {
          const id = `${host}:${session}:${order}`;
          insert.run(row.lastInsertRowid, host, session, 'shared-parent', id, kind, id, order, visibleText, completeness, retention, time(order));
        };
        add(2, `${host} admitted ${session} second`, 'complete', 'operational');
        add(1, `${host} admitted ${session} first`, 'complete', 'promoted');
        add(3, 'expired text', 'complete', 'expired');
        add(4, 'quarantined text', 'complete', 'quarantined');
        add(5, 'partial text', 'partial', 'operational');
        add(6, '', 'complete', 'operational');
        add(7, '   ', 'complete', 'operational');
        add(8, null, 'complete', 'operational');
        add(9, 'assistant not eligible', 'complete', 'operational', 'assistant_turn');
        if (session === 'other-rollout') add(10, 'new eligible turn', 'complete', 'operational');
      }
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('governance correction trajectory', () => {
  it('lists only eligible rows, fences exact rollout and host, and never invents a correction hit', () => {
    const ctx = fixture();
    seed(ctx.dbPath);
    consent(ctx.workspaceDir, 'granted');
    const before = fs.readFileSync(ctx.dbPath);
    const codex = openGovernanceCorrectionTrajectory({ ...ctx, hostKind: 'codex' });
    expect(codex.listRecentSessions({ limit: 1 })).toEqual([{ sessionId: 'other-rollout', updatedAt: time(10) }]);
    expect(codex.listUserTurnsForSession('same-rollout')).toEqual([
      { rawExcerpt: 'codex admitted same-rollout first', createdAt: time(1), correctionDetected: false, correctionCue: null },
      { rawExcerpt: 'codex admitted same-rollout second', createdAt: time(2), correctionDetected: false, correctionCue: null },
    ]);
    expect(codex.listUserTurnsForSession('shared-parent')).toEqual([]);
    expect(fs.readFileSync(ctx.dbPath)).toEqual(before);
  });

  it('checks missing and revoked consent before any SQLite query, including on an already-created reader', () => {
    const ctx = fixture();
    seed(ctx.dbPath);
    const reader = openGovernanceCorrectionTrajectory({ ...ctx, hostKind: 'codex' });
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    expect(reader.listRecentSessions({ limit: 20 })).toEqual([]);
    expect(reader.listUserTurnsForSession('same-rollout')).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    consent(ctx.workspaceDir, 'granted');
    expect(reader.listUserTurnsForSession('same-rollout')).toHaveLength(2);
    expect(prepare).toHaveBeenCalled();
    consent(ctx.workspaceDir, 'revoked');
    prepare.mockClear();
    expect(reader.listRecentSessions({ limit: 20 })).toEqual([]);
    expect(reader.listUserTurnsForSession('same-rollout')).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('returns exact retained MISS excerpts only for the current originating grant', () => {
    const ctx = fixture();
    seed(ctx.dbPath);
    consent(ctx.workspaceDir, 'granted');
    const scope = {workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    const production = new Database(ctx.dbPath);
    try { applyTrajectorySchemaBase(production); } finally { production.close(); }
    expect(assignCueIdentities({...scope,terms:['fixture cue']}).ok).toBe(true);
    const key = 'codex:same-rollout:1';
    const db = new Database(ctx.dbPath);
    try {
      db.prepare('UPDATE governance_observations SET transcript_record_key = ? WHERE logical_key = ?').run('native-fixture-record',key);
      expect(withCurrentConversationConsentGeneration(ctx.workspaceDir,['codex'], generation => {
        db.transaction(() => {
          recordSampledCorrectionMissCandidate(db,{hostKind:'codex',detectionKey:key,storeRevision:1,nowIso:time(3),consentGeneration:generation});
        }).immediate();
        return true;
      })).toBe(true);
    } finally { db.close(); }
    const reader = openGovernanceCorrectionTrajectory({...ctx,hostKind:'codex'});
    expect(reader.listConfirmedMissExcerpts?.()).toEqual([]);
    expect(recordCueFeedback({
      workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,target:{id:CORRECTION_CUE_TARGET_ID,active:true},
      source:{kind:'classifier',evidenceRef:'test-verdict'},verdict:'positive',
      detection:{detectionKey:key,hostKind:'codex',recalled:false,storeRevision:1,attribution:[]},
    })).toMatchObject({ok:true,outcome:'miss'});
    expect(reader.listConfirmedMissExcerpts?.()).toEqual([expect.objectContaining({evidenceKey:expect.any(String),excerpt:'codex admitted same-rollout first',feedbackVersion:expect.any(String)})]);
    expect(readActiveCueFeedbackStats({...scope,hostKind:'codex'})).toMatchObject({ok:true,counts:{miss:1}});
    consent(ctx.workspaceDir,'revoked');
    expect(reader.listConfirmedMissExcerpts?.()).toEqual([]);
    consent(ctx.workspaceDir,'granted');
    expect(reader.listConfirmedMissExcerpts?.()).toEqual([]);
    expect(readActiveCueFeedbackStats({...scope,hostKind:'codex'})).toMatchObject({ok:true,counts:{miss:0}});
  });

  it('treats an uninitialized store or missing observation table as empty without creating either', () => {
    const ctx = fixture();
    consent(ctx.workspaceDir, 'granted');
    const reader = openGovernanceCorrectionTrajectory({ ...ctx, hostKind: 'codex' });
    expect(reader.listRecentSessions({ limit: 20 })).toEqual([]);
    expect(fs.existsSync(ctx.dbPath)).toBe(false);
    const db = new Database(ctx.dbPath);
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    db.close();
    const before = fs.readFileSync(ctx.dbPath);
    expect(reader.listRecentSessions({ limit: 20 })).toEqual([]);
    expect(reader.listUserTurnsForSession('same-rollout')).toEqual([]);
    expect(fs.readFileSync(ctx.dbPath)).toEqual(before);
  });
});
