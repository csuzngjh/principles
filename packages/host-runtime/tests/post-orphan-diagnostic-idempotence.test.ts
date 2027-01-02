import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostEvent } from '@principles/core/host';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { buildForwardObservationRealAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { linkToolCallToOpportunity } from '@principles/core/runtime/forward-evidence';
import { capturePreGateOpportunity } from '../src/forward-observation.js';
import { createProductionHostRuntime } from '../src/index.js';

const workspaces: string[] = [];
const HOST = 'codex';
const SESSION = 'sess-orphan-idem-1';
const TURN = 'turn-orphan-idem-1';

function makeWorkspace(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-orphan-idem-'));
  workspaces.push(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
    `${JSON.stringify(buildForwardObservationRealAuthorization({
      workspaceDir,
      decisionId: 'ORPHAN-IDEM-TEST',
      purpose: 'bounded orphan diagnostic idempotence regression',
      hostKinds: [HOST],
      effectiveAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }), null, 2)}\n`,
  );
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(db);
  db.close();
  return workspaceDir;
}

function orphanEvent(workspaceDir: string, toolCallId: string): HostEvent {
  return {
    kind: 'after_tool_call',
    context: {
      workspaceDir,
      sessionId: SESSION,
      turnId: TURN,
      toolName: 'Bash',
      toolCallId,
      toolInput: { command: 'synthetic-nonsecret-check' },
      toolOutput: { result: { value: 'ok' }, exitCode: 0, durationMs: 15 },
    },
    rawPayload: { host: 'codex' },
    source: 'codex:post_tool_use',
  } as HostEvent;
}

function orphanDiagCount(workspaceDir: string, kind = 'orphan_post_tool_call'): number {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE diagnostic_kind = ?').get(kind) as { n: number }).n);
  } finally {
    db.close();
  }
}

afterEach(() => {
  for (const ws of workspaces.splice(0)) {
    try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* temp cleanup */ }
  }
});

describe('orphan Post coverage diagnostics idempotence (ERR-244 sibling path, real production entry)', () => {
  it('redelivering the SAME physical orphan Post through the production afterToolCall dispatch writes no new diagnostics on replay', async () => {
    const ws = makeWorkspace();
    const runtime = createProductionHostRuntime({ hostKind: HOST });

    const first = await runtime.dispatch(orphanEvent(ws, 'exec-orphan-redeliver-a'));
    expect(first.metadata?.duplicate).not.toBe(true);
    expect(orphanDiagCount(ws)).toBe(1); // first orphan signal MUST be recorded

    // Same physical Post redelivered (catch-up overlap / retry / hook redelivery).
    const second = await runtime.dispatch(orphanEvent(ws, 'exec-orphan-redeliver-a'));
    expect(second.metadata?.duplicate).toBe(true); // caller itself recognizes the redelivery as a duplicate
    expect(orphanDiagCount(ws)).toBe(1); // second pass writes ZERO new diagnostics

    const third = await runtime.dispatch(orphanEvent(ws, 'exec-orphan-redeliver-a'));
    expect(third.metadata?.duplicate).toBe(true);
    expect(orphanDiagCount(ws)).toBe(1);
  });

  it('reverse guard: a DIFFERENT physical orphan Post is still recorded (dedupe never hides real coverage gaps)', async () => {
    const ws = makeWorkspace();
    const runtime = createProductionHostRuntime({ hostKind: HOST });
    await runtime.dispatch(orphanEvent(ws, 'exec-orphan-post-1'));
    await runtime.dispatch(orphanEvent(ws, 'exec-orphan-post-1'));
    await runtime.dispatch(orphanEvent(ws, 'exec-orphan-post-2'));
    expect(orphanDiagCount(ws)).toBe(2);
  });

  it('does not swallow later reconciliation: once Pre arrives, replaying the same Post still links (dedupe is not a blacklist)', async () => {
    const ws = makeWorkspace();
    const runtime = createProductionHostRuntime({ hostKind: HOST });
    await runtime.dispatch(orphanEvent(ws, 'exec-orphan-later-pre'));
    expect(orphanDiagCount(ws)).toBe(1);
    // Replaying while still orphan stays at 1 diagnostic.
    await runtime.dispatch(orphanEvent(ws, 'exec-orphan-later-pre'));
    expect(orphanDiagCount(ws)).toBe(1);
    // Now record a matching Pre opportunity and verify exact correlation still links.
    const pre = capturePreGateOpportunity({
      kind: 'before_tool_call',
      context: {
        workspaceDir: ws, sessionId: SESSION, turnId: TURN, toolName: 'Bash',
        toolCallId: 'exec-orphan-later-pre', toolInput: { command: 'synthetic-nonsecret-check' },
      },
      rawPayload: { host: 'codex' },
      source: 'codex:pre_tool_use',
    } as HostEvent, { hostKind: HOST });
    expect(pre.opportunityId).not.toBeNull();

    const dbPath = path.join(ws, '.state', 'trajectory.db');
    const db = new Database(dbPath);
    try {
      const tc = db.prepare('SELECT id FROM tool_calls WHERE session_id = ? AND tool_use_id = ? ORDER BY id LIMIT 1').get(SESSION, 'exec-orphan-later-pre') as { id: number };
      const linked = linkToolCallToOpportunity(db, {
        hostKind: HOST, sessionId: SESSION, turnId: TURN, toolCallId: 'exec-orphan-later-pre',
        toolCallRowid: Number(tc.id), outcome: 'success', toolName: 'Bash',
        paramsJson: JSON.stringify({ command: 'synthetic-nonsecret-check' }),
      });
      expect(linked.status).toBe('linked');
    } finally {
      db.close();
    }
  });
});

describe('orphan Post replay via production verified-outcome ingestion path (recordVerifiedToolOutcomes -> skipped_final)', () => {
  it('replaying the SAME final Post yields skipped_final on the same rowid and ZERO new orphan diagnostics, while fresh orphans and late-Pre relink still work', async () => {
    const ws = makeWorkspace();
    const { recordVerifiedToolOutcomes } = await import('../src/production-pain-evidence.js');
    const outcome = (toolUseId: string, hostTurnId: string) => ({ toolUseId, hostTurnId, toolName: 'Bash', exitCode: 0, params: { command: 'synthetic-nonsecret-check' } });

    const ins1 = recordVerifiedToolOutcomes({ workspaceDir: ws, sessionId: SESSION, hostKind: HOST, outcomes: [outcome('exec-skipped-1', 'turn-skipped-1')] });
    expect(ins1[0]?.status).toBe('inserted');
    expect(orphanDiagCount(ws)).toBe(1);

    for (let i = 0; i < 3; i++) {
      const r = recordVerifiedToolOutcomes({ workspaceDir: ws, sessionId: SESSION, hostKind: HOST, outcomes: [outcome('exec-skipped-1', 'turn-skipped-1')] });
      expect(r[0]).toMatchObject({ status: 'skipped_final', id: ins1[0]!.id });
      expect(orphanDiagCount(ws)).toBe(1);
    }
    // Fresh orphan still +1
    recordVerifiedToolOutcomes({ workspaceDir: ws, sessionId: SESSION, hostKind: HOST, outcomes: [outcome('exec-skipped-2', 'turn-skipped-2')] });
    expect(orphanDiagCount(ws)).toBe(2);

    // Late Pre for exec-skipped-1 then production replay -> links without new orphan diagnostic
    capturePreGateOpportunity({
      kind: 'before_tool_call',
      context: { workspaceDir: ws, sessionId: SESSION, turnId: 'turn-skipped-1', toolName: 'Bash', toolCallId: 'exec-skipped-1', toolInput: { command: 'synthetic-nonsecret-check' } },
      rawPayload: { host: HOST },
      source: 'codex:pre_tool_use',
    } as HostEvent, { hostKind: HOST, projectDir: ws });
    const afterBackfill1 = recordVerifiedToolOutcomes({ workspaceDir: ws, sessionId: SESSION, hostKind: HOST, outcomes: [outcome('exec-skipped-1', 'turn-skipped-1')] });
    expect(afterBackfill1[0]).toMatchObject({ status: 'skipped_final', id: ins1[0]!.id });
    expect(orphanDiagCount(ws)).toBe(2);

    const db = new Database(path.join(ws, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opp = db.prepare('SELECT correlation_status, tool_call_rowid FROM observation_opportunities WHERE native_tool_call_id = ?').get('exec-skipped-1') as { correlation_status: string; tool_call_rowid: number };
      expect(opp.correlation_status).toBe('linked_exact');
      expect(opp.tool_call_rowid).toBe(ins1[0]!.id);
    } finally { db.close(); }
  });
});
