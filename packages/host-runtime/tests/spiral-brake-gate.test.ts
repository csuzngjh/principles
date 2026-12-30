import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SqliteConnection,
  buildToolSemanticRegistry,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { assembleFacts, type SessionActivityRow } from '../src/fact-assembler.js';
import {
  BUILTIN_SPIRAL_BRAKE_RULE_ID,
  evaluateSpiralRiskBrake,
} from '../src/spiral-brake-evaluator.js';
import { unavailableSessionWriteTargets } from '../src/session-write-targets.js';

function makeActivityRows(
  outcomesNewestFirst: readonly ('success' | 'failure')[],
  baseMs: number,
  stepMs = 1_000,
): SessionActivityRow[] {
  return outcomesNewestFirst.map((outcome, idx) => ({
    id: 1000 - idx,
    toolName: 'exec',
    outcome,
    paramsJson: '{}',
    createdAt: new Date(baseMs - (idx + 1) * stepMs).toISOString(),
  }));
}

describe('SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2 — Fact_Assembler & Spiral Brake Gate', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-spiral-brake-'));
    fs.mkdirSync(path.join(tmpDir, '.state'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.pd'), { recursive: true });
    const initConn = new SqliteConnection({ workspaceDir: tmpDir, readonly: false, bootstrapIfMissing: true });
    initConn.getDb();
    initConn.close();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('assembles session.failRate15 and session.spiralRiskScore in Fact_Assembler with one read', () => {
    const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    const rows = makeActivityRows([
      ...Array<'failure'>(7).fill('failure'),
      ...Array<'success'>(8).fill('success'),
    ], nowMs);
    let readCount = 0;
    const facts = assembleFacts({
      needed: new Set(['session.failRate15', 'session.spiralRiskScore']),
      current: { kind: 'execute', toolName: 'exec' },
      sessionWriteTargets: unavailableSessionWriteTargets('not_needed'),
      readActivity: () => {
        readCount += 1;
        return { rows, truncated: false };
      },
      history: undefined,
      modeState: undefined,
      designGate: undefined,
      toolSemantics: (() => {
        const built = buildToolSemanticRegistry([
          { rawToolName: 'exec', canonicalKind: 'execute' },
          { rawToolName: 'read', canonicalKind: 'read' },
        ]);
        if (!built.ok) throw new Error('test registry invalid');
        return built.registry;
      })(),
      sessionId: 'sess-1',
      beforeKey: new Date(nowMs).toISOString(),
      projectRoot: tmpDir,
    });
    expect(readCount).toBe(1);
    expect(facts['session.failRate15']).toBeCloseTo(7 / 15, 6);
    expect(typeof facts['session.spiralRiskScore']).toBe('number');
    expect(facts['session.spiralRiskScore'] as number).toBeGreaterThan(0);
  });

  it('records shadow ledger observation without emitting advisory in shadow mode', () => {
    const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
    const rows = makeActivityRows([
      ...Array<'failure'>(7).fill('failure'),
      ...Array<'success'>(8).fill('success'),
    ], now.getTime());

    const res = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-shadow',
      toolCallId: 'tc-shadow-1',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'shadow', riskThreshold: 0, cooldownCalls: 5 },
    });

    expect(res.triggered).toBe(true);
    expect(res.mode).toBe('shadow');
    expect(res.conclusion).toBe('observe');
    expect(res.advisoryText).toBeUndefined();

    const conn = new SqliteConnection({ workspaceDir: tmpDir, readonly: true, bootstrapIfMissing: false });
    try {
      const store = new SqliteDecisionLedgerStore(conn);
      const decisions = store.listDecisionsForSession(tmpDir, 'sess-shadow', 10);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.ruleId).toBe(BUILTIN_SPIRAL_BRAKE_RULE_ID);
      expect(decisions[0]?.mode).toBe('shadow');
      expect(decisions[0]?.conclusion).toBe('observe');
    } finally {
      conn.close();
    }
  });

  it('emits non-blocking remind advisory and enforces cross-process 5-call cooldown', () => {
    const t0 = Date.UTC(2026, 11, 30, 12, 0, 0);
    const highRiskRows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], t0);

    // Call 1: triggers remind
    const first = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-remind',
      toolCallId: 'tc-remind-1',
      hostKind: 'codex',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows: highRiskRows, truncated: false }),
      now: new Date(t0),
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(first.triggered).toBe(true);
    expect(first.conclusion).toBe('remind');
    expect(first.advisoryText).toContain('[刹车提醒]');

    // Call 2: only 2 new executed calls after first reminder -> suppressed by cooldown
    const t1 = t0 + 30_000;
    const twoNewRows: SessionActivityRow[] = [
      { id: 2002, toolName: 'exec', outcome: 'failure', paramsJson: '{}', createdAt: new Date(t1 - 1_000).toISOString() },
      { id: 2001, toolName: 'exec', outcome: 'failure', paramsJson: '{}', createdAt: new Date(t1 - 2_000).toISOString() },
      ...highRiskRows,
    ];
    const second = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-remind',
      toolCallId: 'tc-remind-2',
      hostKind: 'codex',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows: twoNewRows, truncated: false }),
      now: new Date(t1),
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(second.triggered).toBe(true);
    expect(second.conclusion).toBe('observe');
    expect(second.advisoryText).toBeUndefined();
  });

  it('degrades remind to observe when advisoryChannelAvailable is false (never blocks)', () => {
    const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
    const rows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], now.getTime());

    const res = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-no-channel',
      toolCallId: 'tc-no-channel-1',
      hostKind: 'workbuddy',
      canonicalKind: 'execute',
      locale: 'en',
      advisoryChannelAvailable: false,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(res.triggered).toBe(true);
    expect(res.conclusion).toBe('observe');
    expect(res.advisoryText).toBeUndefined();
    expect(res.degradedReason).toContain('advisory_channel_unavailable');
  });

  it('does nothing when mode is off', () => {
    let readCalled = false;
    const res = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-off',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => {
        readCalled = true;
        return { rows: [], truncated: false };
      },
      now: new Date(),
      configOverride: { mode: 'off', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(res.triggered).toBe(false);
    expect(readCalled).toBe(false);
  });
});
