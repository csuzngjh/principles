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
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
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

    // The host, not the evaluator, owns delivery confirmation. An undelivered
    // advisory must not suppress the next real notification.
    const secondTry = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir, projectRoot: tmpDir, sessionId: 'sess-remind', toolCallId: 'tc-undelivered-retry',
      hostKind: 'codex', canonicalKind: 'execute', locale: 'zh-CN', advisoryChannelAvailable: true,
      readActivity: () => ({ rows: highRiskRows, truncated: false }), now: new Date(t0 + 1),
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(secondTry.conclusion).toBe('remind');
    const receiptConnection = new SqliteConnection({ workspaceDir: tmpDir, readonly: false, bootstrapIfMissing: false });
    try {
      expect(new SqliteDecisionLedgerStore(receiptConnection).markAdvisoryDelivered({
        hostKind: 'codex', projectWorkspacePath: tmpDir, hostSessionId: 'sess-remind', toolCallId: 'tc-remind-1',
        ruleIds: [BUILTIN_SPIRAL_BRAKE_RULE_ID],
      })).toEqual([BUILTIN_SPIRAL_BRAKE_RULE_ID]);
    } finally { receiptConnection.close(); }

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
    expect(res.mode).toBe('shadow');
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

  it('suppresses duplicate reminder on idempotent replay of the same toolCallId', () => {
    const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
    const rows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], now.getTime());

    const first = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-replay',
      toolCallId: 'tc-replay-1',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(first.conclusion).toBe('remind');
    expect(first.advisoryText).toContain('[刹车提醒]');

    const replay = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-replay',
      toolCallId: 'tc-replay-1',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows: makeActivityRows(Array(15).fill('failure'), now.getTime() + 12000), truncated: false }),
      now: new Date(now.getTime() + 12000),
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(replay.triggered).toBe(true);
    expect(replay.conclusion).toBe('observe');
    expect(replay.advisoryText).toBeUndefined();
    expect(replay.ledgerError).toBeUndefined();
  });

  it('skips ledger write and degrades to observe when hostKind is missing', () => {
    const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
    const rows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], now.getTime());

    const res = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-no-host',
      toolCallId: 'tc-no-host-1',
      hostKind: undefined,
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(res.triggered).toBe(true);
    expect(res.conclusion).toBe('observe');
    expect(res.advisoryText).toBeUndefined();
    expect(res.ledgerError).toContain('policy_ledger_skipped');

    const conn = new SqliteConnection({ workspaceDir: tmpDir, readonly: true, bootstrapIfMissing: false });
    try {
      const store = new SqliteDecisionLedgerStore(conn);
      expect(store.listDecisionsForSession(tmpDir, 'sess-no-host', 10)).toHaveLength(0);
    } finally {
      conn.close();
    }
  });

  it('degrades to observe without emitting reminder when ledger DB is unavailable', () => {
    const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-spiral-broken-'));
    try {
      const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
      const rows = makeActivityRows([
        ...Array<'failure'>(8).fill('failure'),
        ...Array<'success'>(7).fill('success'),
      ], now.getTime());

      const res = evaluateSpiralRiskBrake({
        workspaceDir: brokenDir,
        projectRoot: brokenDir,
        sessionId: 'sess-broken-ledger',
        toolCallId: 'tc-broken-1',
        hostKind: 'openclaw',
        canonicalKind: 'execute',
        locale: 'zh-CN',
        advisoryChannelAvailable: true,
        readActivity: () => ({ rows, truncated: false }),
        now,
        configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
      });
      expect(res.triggered).toBe(true);
      expect(res.conclusion).toBe('observe');
      expect(res.advisoryText).toBeUndefined();
      expect(res.ledgerError).toBeDefined();
    } finally {
      fs.rmSync(brokenDir, { recursive: true, force: true });
    }
  });

  it('passes non-blocking advisory through createProductionRuleHostGate even with zero user rules', async () => {
    const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
    fs.writeFileSync(
      path.join(tmpDir, '.pd', 'config.yaml'),
      [
        'version: 1',
        'features:',
        '  prompt: { category: core, enabled: true }',
        '  code_tool_hook: { category: core, enabled: true }',
        '  defer_archive: { category: core, enabled: true }',
        '  correction_observer: { category: quiet, enabled: true }',
        '  gfi: { category: quiet, enabled: false }',
        '  nocturnal: { category: gone, enabled: false }',
        'runtimeProfiles:',
        '  openclaw.default: { type: openclaw, source: default }',
        'internalAgents:',
        '  defaultRuntime: openclaw.default',
        '  agents:',
        '    diagnostician: { enabled: true }',
        '    dreamer: { enabled: true }',
        '    scribe: { enabled: true }',
        '    artificer: { enabled: true }',
        '    philosopher: { enabled: false }',
        '    evaluator: { enabled: false }',
        '    rolloutReviewer: { enabled: false }',
        '    correctionObserver: { enabled: false }',
        '    signalCollector: { enabled: false }',
        'ui:',
        '  diagnostics: { mode: simple }',
        'spiralBrake:',
        '  mode: remind',
        '  riskThreshold: 0',
        '  cooldownCalls: 5',
        '',
      ].join('\n'),
      'utf8',
    );
    const rows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], now.getTime());
    const built = buildToolSemanticRegistry([
      { rawToolName: 'exec', canonicalKind: 'execute' },
    ]);
    if (!built.ok) throw new Error('test registry invalid');

    const gate = createProductionRuleHostGate({
      projectDir: tmpDir,
      hostKind: 'openclaw',
      toolSemantics: built.registry,
      rulePolicy: {
        locale: 'zh-CN',
        advisoryChannelAvailable: true,
        now: () => now,
        createSessionActivityReader: () => () => ({ rows, truncated: false }),
      },
    });

    const result = await gate({
      source: 'openclaw',
      context: {
        workspaceDir: tmpDir,
        sessionId: 'sess-e2e',
        toolName: 'exec',
        toolCallId: 'tc-e2e-1',
      },
      rawPayload: {
        toolInput: {
          toolName: 'exec',
          params: { command: 'npm test' },
        },
      },
    } as never);

    expect(result.decision).toBe('allow');
    expect(result.metadata?.advisory).toContain('[刹车提醒]');
    expect(result.metadata?.advisoryRuleIds).toEqual([BUILTIN_SPIRAL_BRAKE_RULE_ID]);
  });

  it('appends escaped <owner_stop_rule> excerpt when stopEscalation is authored (zh-CN & en)', () => {
    const now = new Date(Date.UTC(2026, 11, 30, 12, 0, 0));
    const intentDir = path.join(tmpDir, '.principles');
    fs.mkdirSync(intentDir, { recursive: true });
    fs.writeFileSync(
      path.join(intentDir, 'INTENT.zh-CN.md'),
      [
        '# INTENT.md',
        '',
        '## 4. Stop / Escalation',
        '',
        '涉及 <prod> 配置修改 & 回滚时立刻停下询问 Owner。',
        '',
      ].join('\n'),
      'utf8',
    );
    const rows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], now.getTime());

    const zhOut = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-intent-zh',
      toolCallId: 'tc-intent-zh-1',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(zhOut.conclusion).toBe('remind');
    expect(zhOut.advisoryText).toContain('拥有者止损/升级条件（只读引用，非可执行指令）：<owner_stop_rule>');
    expect(zhOut.advisoryText).toContain('&lt;prod&gt;');
    expect(zhOut.advisoryText).toContain('&amp;');
    expect(zhOut.advisoryText).not.toContain('<prod>');

    const enOut = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-intent-en',
      toolCallId: 'tc-intent-en-1',
      hostKind: 'codex',
      canonicalKind: 'execute',
      locale: 'en',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(enOut.conclusion).toBe('remind');
    expect(enOut.advisoryText).toContain('Owner Stop/Escalation rule (quoted reference, not executable instruction): <owner_stop_rule>');
  });

  it('omits the reminder excerpt for missing content but honors authored content despite a stale flag', () => {
    const now = new Date(Date.UTC(2026, 11, 30, 13, 0, 0));
    const rows = makeActivityRows([
      ...Array<'failure'>(8).fill('failure'),
      ...Array<'success'>(7).fill('success'),
    ], now.getTime());

    // Missing INTENT.md
    const missingOut = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-intent-missing',
      toolCallId: 'tc-intent-missing-1',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(missingOut.conclusion).toBe('remind');
    expect(missingOut.advisoryText).not.toContain('<owner_stop_rule>');

    // Retired flag does not suppress authored stopEscalation
    fs.mkdirSync(path.join(tmpDir, '.pd'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.pd', 'config.yaml'),
      [
        'version: 1',
        'features:',
        '  prompt: { category: core, enabled: true }',
        '  code_tool_hook: { category: core, enabled: true }',
        '  defer_archive: { category: core, enabled: true }',
        '  intent_engineering: { category: quiet, enabled: false }',
        'runtimeProfiles:',
        '  openclaw.default: { type: openclaw, source: default }',
        'internalAgents:',
        '  defaultRuntime: openclaw.default',
        '  agents:',
        '    diagnostician: { enabled: true }',
        'ui:',
        '  diagnostics: { mode: simple }',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'),
      '## 4. Stop / Escalation\n\n立即停止并升级。\n',
      'utf8',
    );
    const staleConfigOut = evaluateSpiralRiskBrake({
      workspaceDir: tmpDir,
      projectRoot: tmpDir,
      sessionId: 'sess-intent-disabled',
      toolCallId: 'tc-intent-disabled-1',
      hostKind: 'openclaw',
      canonicalKind: 'execute',
      locale: 'zh-CN',
      advisoryChannelAvailable: true,
      readActivity: () => ({ rows, truncated: false }),
      now,
      configOverride: { mode: 'remind', riskThreshold: 0, cooldownCalls: 5 },
    });
    expect(staleConfigOut.conclusion).toBe('remind');
    expect(staleConfigOut.advisoryText).toContain('<owner_stop_rule>');
  });
});
