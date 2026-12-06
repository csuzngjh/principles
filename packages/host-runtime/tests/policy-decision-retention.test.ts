import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { runTrajectoryRetention } from '../src/trajectory-retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-11T12:00:00.000Z');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function iso(daysAgo: number): Date { return new Date(NOW - daysAgo * DAY_MS); }

function decisionInput(toolCallId: string, workspaceDir: string) {
  return {
    ruleId: 'rule-retention', ruleLineageId: 'line-retention', artifactId: 'artifact-retention', activationId: 'activation-retention',
    mode: 'live' as const, hostKind: 'openclaw' as const, projectWorkspacePath: workspaceDir, hostSessionId: 'session-retention', toolCallId,
    exprResult: 'true' as const, conclusion: 'observe' as const, missing: { acts: [], customChecks: [] },
    trace: { conditions: [], unknownFacts: [], notes: [], truncated: false }, facts: {}, advisoryDelivered: false,
  };
}

describe('policy decision retention production sweep wiring', () => {
  it('purges only decisions older than the trajectory sweep cutoff through the existing worker entry point', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-retention-'));
    dirs.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(getDefaultPdConfig()), 'utf8');
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    trajectory.pragma('journal_mode = WAL');
    applyTrajectorySchemaBase(trajectory, { views: false });
    trajectory.prepare("INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at) VALUES ('s','t','ok','{}',?)").run(iso(200).toISOString());
    trajectory.close();

    const connection = new SqliteConnection(workspaceDir);
    try {
      const store = new SqliteDecisionLedgerStore(connection);
      store.recordDecision(decisionInput('old-decision', workspaceDir), iso(250));
      store.recordDecision(decisionInput('kept-decision', workspaceDir), iso(100));
    } finally { connection.close(); }

    const report = runTrajectoryRetention({ workspaceDir, trigger: 'manual', now: () => NOW });

    expect(report.outcome).toBe('completed');
    expect(report.policyDecisions).toEqual({ status: 'purged', purged: 1 });
    const verify = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const remaining = new SqliteDecisionLedgerStore(verify).listDecisionsForSession(workspaceDir, 'session-retention', 10).map((row) => row.toolCallId);
      expect(remaining).toEqual(['kept-decision']);
    } finally { verify.close(); }
  });

  it('isolates a damaged governance ledger as a degraded cleanup result without falsifying the completed trajectory sweep', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-retention-damaged-'));
    dirs.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(getDefaultPdConfig()), 'utf8');
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'state.db'), 'not sqlite', 'utf8');
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    trajectory.pragma('journal_mode = WAL');
    applyTrajectorySchemaBase(trajectory, { views: false });
    trajectory.close();

    const report = runTrajectoryRetention({ workspaceDir, trigger: 'manual', now: () => NOW });

    expect(report.outcome).toBe('completed');
    expect(report.policyDecisions?.status).toBe('degraded');
    expect(report.policyDecisions?.reason).toContain('policy_decisions_retention_failed:');
    expect(report.policyDecisions?.nextAction).toContain('Inspect the governance state.db');
  });
});
