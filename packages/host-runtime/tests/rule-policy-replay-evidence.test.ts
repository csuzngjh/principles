import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, buildToolSemanticRegistry } from '@principles/core/runtime';
import { simulatePolicyReplay, type PolicyEnv, type RulePolicyV2 } from '@principles/core/runtime/internalization/rule-policy-gate';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  buildPolicyReplaySessionTimelines,
  readPolicyReplayTrajectoryRows,
  reconstructPolicySourceCaseFromRows,
  type PolicyReplayTrajectoryRow,
} from '../src/rule-policy-replay-evidence.js';
import { CAPTURED_CODE_MODE_DECLARATION_WRITE } from './helpers/captured-code-mode-declaration.js';

const built = buildToolSemanticRegistry([{ rawToolName: 'write_file', canonicalKind: 'write' }]);
if (!built.ok) throw new Error('test registry invalid');
const toolSemantics = built.registry;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const POLICY: RulePolicyV2 = {
  version: 2,
  principleId: 'P-replay',
  appliesTo: ['write'],
  trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 2 } },
  obligation: {
    label: 'large change',
    acts: ['investigate'],
    customChecks: [],
    freshAfter: 'session',
    scope: { enforce: false },
    requireEvidenceCrossCheck: false,
  },
  suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
  extraExemptPrefixes: [],
  messages: { why: 'large changes need investigation' },
  tests: [
    { id: 'source-trigger', origin: 'source', description: 'source', facts: { 'session.writeTargets': 2 }, expect: 'trigger' },
    { id: 'positive-one', origin: 'positive', description: 'positive', facts: { 'session.writeTargets': 0 }, expect: 'no_trigger' },
    { id: 'positive-two', origin: 'positive', description: 'positive', facts: { 'session.writeTargets': 1 }, expect: 'no_trigger' },
    { id: 'negative-one', origin: 'negative', description: 'negative', facts: { 'session.writeTargets': 2 }, expect: 'trigger' },
    { id: 'negative-two', origin: 'negative', description: 'negative', facts: { 'session.writeTargets': 3 }, expect: 'trigger' },
  ],
};

const ENV: PolicyEnv = { locale: 'en', platform: process.platform, ruleId: 'rule-replay', effectiveExemptPrefixes: ['.principles/modes/'] };
const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute, 0)).toISOString();

function row(args: { readonly id: number; readonly projectDir: string; readonly target: string; readonly minute: number; readonly over?: Partial<PolicyReplayTrajectoryRow> }): PolicyReplayTrajectoryRow {
  const { id, projectDir, target, minute, over = {} } = args;
  return {
    id,
    sessionId: 's-replay',
    toolName: 'write_file',
    outcome: 'success',
    paramsJson: JSON.stringify({ file_path: target }),
    createdAt: at(minute),
    projectDir,
    hostKind: 'codex',
    toolUseId: `tu-${id}`,
    ...over,
  };
}

function seedWorkspace(projectDir: string): { workspace: string; rows: PolicyReplayTrajectoryRow[] } {
  const workspace = tempdir('pd-replay-gov-');
  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspace)), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(workspace));
  applyTrajectorySchemaBase(db);
  const rows = [row({ id: 1, projectDir, target: 'src/a.ts', minute: 1 }), row({ id: 2, projectDir, target: 'src/b.ts', minute: 2 })];
  const insert = db.prepare(`INSERT INTO tool_calls
    (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const entry of rows) {
    insert.run(entry.sessionId, entry.toolName, entry.outcome, entry.paramsJson, entry.createdAt, entry.projectDir, entry.hostKind, entry.toolUseId ?? null);
  }
  db.close();
  return { workspace, rows };
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

describe('rule-policy replay evidence', () => {
  it.each([['/etc/test.conf', true], ['src/a.ts', false]] as const)('derives the same path risk for %s in the input and facts', (target, expected) => {
    const [timeline] = buildPolicyReplaySessionTimelines([
      row({ id: 1, projectDir: '/project', target, minute: 1 }),
    ], POLICY, { toolSemantics, platform: 'linux', neededFactIds: new Set(['action.isSensitivePath']) });
    expect(timeline?.calls[0]?.input.workspace.isRiskPath).toBe(expected);
    expect(timeline?.calls[0]?.facts['action.isSensitivePath']).toBe(expected);
  });

  it('excludes calls the host would never route while retaining a skip reason', () => {
    const unreachable = row({ id: 3, projectDir: '/project', target: 'src/b', minute: 1, over: { toolName: 'unsupported' } });
    const reasons: string[] = [];
    expect(buildPolicyReplaySessionTimelines([unreachable], POLICY, { toolSemantics, onSkipped: reason => reasons.push(reason) })).toEqual([]);
    expect(reasons).toEqual(['canonical_kind_not_evaluable']);
    expect(reconstructPolicySourceCaseFromRows({ rows: [unreachable], toolCallId: 3, policy: POLICY, options: { toolSemantics } })).toBeNull();
  });

  it('rebuilds session.writeTargets with the production computation and replay first-triggers at the second write', () => {
    const projectDir = tempdir('pd-replay-project-');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    const timelines = buildPolicyReplaySessionTimelines([
      row({ id: 1, projectDir, target: 'src/a.ts', minute: 1 }),
      row({ id: 2, projectDir, target: 'src/b.ts', minute: 2 }),
    ], POLICY, { toolSemantics, platform: process.platform });
    expect(timelines).toHaveLength(1);
    expect(timelines[0]?.calls).toHaveLength(2);
    expect(timelines[0]?.calls[0]?.facts['session.writeTargets']).toBe(1);
    expect(timelines[0]?.calls[1]?.facts['session.writeTargets']).toBe(2);
    const report = simulatePolicyReplay(POLICY, timelines, ENV);
    expect(report.firstTriggers.map((trigger) => trigger.sequence)).toEqual([2]);
    expect(report.triggerShare).toBe(1);
  });


  it('reconstructs the captured OpenClaw Code Mode write with the production classification', () => {
    const builtOpenClaw = buildToolSemanticRegistry([{ rawToolName: 'exec', canonicalKind: 'execute' }]);
    if (!builtOpenClaw.ok) throw new Error('openclaw test registry invalid');
    const projectDir = tempdir('pd-replay-project-');
    const capturedRow = row({
      id: 9,
      projectDir,
      target: '',
      minute: 9,
      over: {
        toolName: 'exec',
        hostKind: 'openclaw',
        paramsJson: JSON.stringify({
          awaitResults: true,
          code: CAPTURED_CODE_MODE_DECLARATION_WRITE,
          title: 'Write modes evidence JSON only',
        }),
      },
    });
    const timelines = buildPolicyReplaySessionTimelines([capturedRow], POLICY, { toolSemantics: builtOpenClaw.registry, platform: process.platform });
    const action = timelines[0]?.calls[0]?.input.action;
    expect(action?.canonicalKind).toBe('write');
    expect(action?.normalizedPath).toBe('.principles/modes/execute-after-write-check-pd-post3.json');
    expect(action?.targetPaths).toEqual(['.principles/modes/execute-after-write-check-pd-post3.json']);
  });

  it('reads trajectory rows read-only without changing db or wal bytes', () => {
    const projectDir = tempdir('pd-replay-project-');
    const { workspace } = seedWorkspace(projectDir);
    const dbPath = resolveTrajectoryDbPath(workspace);
    const walPath = `${dbPath}-wal`;
    const beforeDb = sha256(dbPath);
    const beforeWal = fs.existsSync(walPath) ? sha256(walPath) : null;
    const result = readPolicyReplayTrajectoryRows(workspace);
    expect(result.rows).toHaveLength(2);
    expect(result.skippedUnscopedRows).toBe(0);
    expect(sha256(dbPath)).toBe(beforeDb);
    expect(fs.existsSync(walPath) ? sha256(walPath) : null).toBe(beforeWal);
  });

  it('filters rows at --since and skips rows without host/project scope', () => {
    const projectDir = tempdir('pd-replay-project-');
    const { workspace } = seedWorkspace(projectDir);
    const db = new Database(resolveTrajectoryDbPath(workspace));
    db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind)
      VALUES ('s-replay', 'write_file', 'success', '{}', ?, NULL, NULL)`).run(at(3));
    db.close();
    const result = readPolicyReplayTrajectoryRows(workspace, { since: at(2) });
    expect(result.rows.map((entry) => entry.id)).toEqual([2]);
    expect(result.skippedUnscopedRows).toBe(1);
  });

  it('reads a numeric window without changing database bytes or ordinary scoped readers', () => {
    const projectDir = tempdir('pd-replay-project-');
    const { workspace } = seedWorkspace(projectDir);
    const dbPath = resolveTrajectoryDbPath(workspace);
    const db = new Database(dbPath);
    const insert = db.prepare(`INSERT INTO tool_calls
      (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind)
      VALUES (?, 'write_file', 'success', '{}', ?, ?, ?)`);
    insert.run('s-replay', '2025-12-31T23:01:00.000-01:00', projectDir, 'codex');
    insert.run('other-session', at(1), projectDir, 'codex');
    insert.run('s-replay', at(1), '/other-project', 'codex');
    insert.run('s-replay', at(1), projectDir, 'openclaw');
    db.close();
    const before = sha256(dbPath);
    const scope = { hostKinds: ['codex'] as const, projectDir, sessionId: 's-replay' };
    const scoped = readPolicyReplayTrajectoryRows(workspace, {
      ...scope, timeWindow: { fromMs: Date.parse(at(1)), throughMs: Date.parse(at(2)), beforeMs: Date.parse(at(2)) }, maxRows: 3,
    });
    expect(scoped.rows.map(r => r.id)).toEqual([1, 3]);
    expect(readPolicyReplayTrajectoryRows(workspace, { ...scope, since: at(1) }).rows.map(r => r.id)).toEqual([1, 2]);
    expect(sha256(dbPath)).toBe(before);
  });

  it('rejects invalid numeric window parameters and incompatible cursors before reading', () => {
    const { workspace } = seedWorkspace(tempdir('pd-replay-project-'));
    expect(() => readPolicyReplayTrajectoryRows(workspace, { timeWindow: { fromMs: NaN } })).toThrow('replay_time_window_invalid');
    expect(() => readPolicyReplayTrajectoryRows(workspace, { timeWindow: { fromMs: 1, throughMs: Infinity } })).toThrow('replay_time_window_invalid');
    expect(() => readPolicyReplayTrajectoryRows(workspace, { timeWindow: { fromMs: 1 }, since: at(1) })).toThrow('replay_time_window_invalid');
    expect(() => readPolicyReplayTrajectoryRows(workspace, { timeWindow: { fromMs: 1 }, afterCursor: { createdAt: at(1), id: 1 } })).toThrow('replay_time_window_invalid');
  });

  it('reconstructs a source PolicyTestCase without filling unproven facts', () => {
    const projectDir = tempdir('pd-replay-project-');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    const rows = [row({ id: 1, projectDir, target: 'src/a.ts', minute: 1 }), row({ id: 2, projectDir, target: 'src/b.ts', minute: 2 })];
    const testCase = reconstructPolicySourceCaseFromRows({ rows, toolCallId: 2, policy: POLICY, options: { toolSemantics, platform: process.platform } });
    expect(testCase).not.toBeNull();
    expect(testCase).toMatchObject({ id: 'source-2', origin: 'source', expect: 'trigger' });
    expect(testCase?.facts['session.writeTargets']).toBe(2);
  });
});
