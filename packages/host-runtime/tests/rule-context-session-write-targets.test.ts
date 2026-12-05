/**
 * SPEC-PD-RULE-POLICY-001 task 3.8 — `facts.sessionWriteTargets` on the Codex
 * and WorkBuddy context providers. The value is computed from the WHOLE
 * session (no 100-row window) and is present whether or not the history window
 * is available. A branch that cannot reliably locate session + project scope
 * reports `unavailable` with a structured reason instead of inventing a count.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { validateRuleContextV2 } from '@principles/core/runtime/internalization/rule-context-v2';
import { createCodexRuleContextProvider } from '../src/codex-rule-context-provider.js';
import { createWorkbuddyRuleContextProvider } from '../src/workbuddy-rule-context-provider.js';
import type { ProductionRuleContextRequest } from '../src/production-rulehost-gate.js';
import { CODEX_TOOL_SEMANTICS } from '../../codex-adapter/src/tool-semantics.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../workbuddy-adapter/src/tool-semantics.js';
import {
  CONSISTENCY_CURRENT_TARGET,
  CONSISTENCY_EXPECTED_LOWER_BOUND,
  CONSISTENCY_ROWS,
} from './fixtures/session-write-consistency.js';

const CUTOFF = new Date('2026-10-28T12:00:00.000Z');
const SESSION = 'session-swt';
const roots: string[] = [];

interface Ctx {
  history: { status: string; truncated: boolean; unavailableReason?: string };
  facts: { sessionWriteTargets?: unknown };
}

interface HostCase {
  name: 'codex' | 'workbuddy';
  hostKind: string;
  writeTool: string;
  readTool: string;
  executeTool: string;
  disabledReason: string;
  scopeMismatchReason: string;
  make(input: { workspaceDir: string; projectDir: string; enabled?: boolean; cutoffAt?: Date }): (request: ProductionRuleContextRequest) => unknown;
}

const HOSTS: readonly HostCase[] = [
  {
    name: 'codex',
    hostKind: 'codex',
    writeTool: 'write_file',
    readTool: 'read_file',
    executeTool: 'Bash',
    disabledReason: 'codex_rule_context_disabled',
    scopeMismatchReason: 'codex_pre_tool_scope_mismatch',
    make: ({ workspaceDir, projectDir, enabled = true, cutoffAt = CUTOFF }) => createCodexRuleContextProvider({
      workspaceDir, projectDir, enabled, cutoffAt, currentToolUseId: 'current-call', toolSemantics: CODEX_TOOL_SEMANTICS,
    }),
  },
  {
    name: 'workbuddy',
    hostKind: 'workbuddy',
    writeTool: 'Write',
    readTool: 'Read',
    executeTool: 'Bash',
    disabledReason: 'workbuddy_rule_context_disabled',
    scopeMismatchReason: 'workbuddy_pre_tool_scope_mismatch',
    make: ({ workspaceDir, projectDir, enabled = true, cutoffAt = CUTOFF }) => createWorkbuddyRuleContextProvider({
      workspaceDir, projectDir, enabled, cutoffAt, currentToolCallId: 'current-call', toolSemantics: WORKBUDDY_TOOL_SEMANTICS,
    }),
  },
];

function setup(options: { hostKindColumn?: boolean; createDb?: boolean } = {}): { workspaceDir: string; projectDir: string; db: Database.Database | null } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-swt-ws-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-swt-proj-'));
  roots.push(workspaceDir, projectDir);
  if (options.createDb === false) return { workspaceDir, projectDir, db: null };
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  db.exec(`CREATE TABLE tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, tool_use_id TEXT,
    project_dir TEXT${options.hostKindColumn === false ? '' : ', host_kind TEXT'},
    outcome TEXT NOT NULL, params_json TEXT NOT NULL, created_at TEXT NOT NULL)`);
  return { workspaceDir, projectDir, db };
}

let seq = 0;
function addCall(db: Database.Database, host: HostCase, projectDir: string | null, input: {
  tool: string; params: unknown; outcome?: string; sessionId?: string; hostKind?: string | null;
}): void {
  seq += 1;
  const createdAt = new Date(CUTOFF.getTime() - 3_600_000 + seq * 1000).toISOString();
  const columns = db.prepare('PRAGMA table_info(tool_calls)').all().map((c) => (c as { name: string }).name);
  const withHost = columns.includes('host_kind');
  const base = [input.sessionId ?? SESSION, input.tool, `call-${seq}`, projectDir];
  const tail = [input.outcome ?? 'success', typeof input.params === 'string' ? input.params : JSON.stringify(input.params), createdAt];
  if (withHost) {
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, tool_use_id, project_dir, host_kind, outcome, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(...base, input.hostKind === undefined ? host.hostKind : input.hostKind, ...tail);
  } else {
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, tool_use_id, project_dir, outcome, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(...base, ...tail);
  }
}

function writeRow(db: Database.Database, host: HostCase, projectDir: string | null, filePath: string, outcome = 'success', extra: { hostKind?: string | null } = {}): void {
  addCall(db, host, projectDir, { tool: host.writeTool, params: { file_path: filePath, content: 'x' }, outcome, ...extra });
}

function request(workspaceDir: string, host: HostCase, projectDir: string, overrides: Partial<ProductionRuleContextRequest> = {}, target = 'src/cur.ts'): ProductionRuleContextRequest {
  return {
    workspaceDir,
    sessionId: SESSION,
    targetPath: target,
    targetEvidence: 'structured_path',
    toolName: host.writeTool,
    rawPayload: { toolInput: { toolName: host.writeTool, params: { file_path: path.join(projectDir, target), content: 'x' } } },
    ...overrides,
  };
}

function run(host: HostCase, s: { workspaceDir: string; projectDir: string }, overrides: Partial<ProductionRuleContextRequest> = {}, target = 'src/cur.ts', provider?: (r: ProductionRuleContextRequest) => unknown): Ctx {
  const fn = provider ?? host.make(s);
  const context = fn(request(s.workspaceDir, host, s.projectDir, overrides, target));
  expect(validateRuleContextV2(context).valid).toBe(true);
  return context as Ctx;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.each(HOSTS)('$name provider: facts.sessionWriteTargets (task 3.8)', (host) => {
  it('counts the whole session even when the 100-row history window is truncated', () => {
    const s = setup();
    for (let i = 0; i < 130; i += 1) writeRow(s.db!, host, s.projectDir, `src/f${i}.ts`, i % 2 === 0 ? 'success' : 'unknown');
    addCall(s.db!, host, s.projectDir, { tool: host.executeTool, params: { command: 'ls' } });
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.history).toMatchObject({ status: 'available', truncated: true });
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 131, includesCurrent: true });
  });

  it('is available even when the history window is unavailable (no prior session history)', () => {
    const s = setup();
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.history).toMatchObject({ status: 'unavailable', unavailableReason: 'no_prior_session_history' });
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 1, includesCurrent: true });
  });

  it('does not count execute rows, reads, blocked rows, duplicates, <path:basename> targets or exempt plan files', () => {
    const s = setup();
    for (const row of CONSISTENCY_ROWS) {
      if (row.kind === 'write') writeRow(s.db!, host, s.projectDir, row.filePath ?? '', row.outcome);
      else if (row.kind === 'read') addCall(s.db!, host, s.projectDir, { tool: host.readTool, params: { file_path: row.filePath }, outcome: row.outcome });
      else addCall(s.db!, host, s.projectDir, { tool: host.executeTool, params: { command: row.command }, outcome: row.outcome });
    }
    s.db!.close();
    const ctx = run(host, s, {}, CONSISTENCY_CURRENT_TARGET);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: CONSISTENCY_EXPECTED_LOWER_BOUND, includesCurrent: true });
  });

  it('reports lowerBound 0 when every history and current target is exempt', () => {
    const s = setup();
    writeRow(s.db!, host, s.projectDir, '.principles/modes/a.json');
    writeRow(s.db!, host, s.projectDir, '.principles/modes/b.json');
    s.db!.close();
    const ctx = run(host, s, {}, '.principles/modes/c.json');
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 0, includesCurrent: true });
  });

  it('applies this host\'s default exemptions only: memory/ is NOT exempt on this host', () => {
    const s = setup();
    writeRow(s.db!, host, s.projectDir, 'memory/x.md');
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 2, includesCurrent: true });
  });

  it('still computes when the window reader finds unscoped prior rows (history unavailable, exact-scope rows only)', () => {
    const s = setup();
    writeRow(s.db!, host, s.projectDir, 'src/a.ts');
    writeRow(s.db!, host, null, 'src/unscoped.ts');
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.history).toMatchObject({ status: 'unavailable', unavailableReason: 'trajectory_project_scope_incomplete' });
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 2, includesCurrent: true });
  });

  it('a read failure becomes unavailable with a structured reason (trajectory missing the host_kind column)', () => {
    const s = setup({ hostKindColumn: false });
    writeRow(s.db!, host, s.projectDir, 'src/a.ts');
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.facts.sessionWriteTargets).toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/^session_write_targets_failed:/) });
  });

  it('a missing trajectory database becomes unavailable with a structured reason', () => {
    const s = setup({ createDb: false });
    const ctx = run(host, s);
    expect(ctx.history.status).toBe('unavailable');
    expect(ctx.facts.sessionWriteTargets).toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/^session_write_targets_failed:/) });
  });

  it('a corrupt params_json row becomes unavailable instead of being skipped', () => {
    const s = setup();
    addCall(s.db!, host, s.projectDir, { tool: host.writeTool, params: '{not json' });
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.facts.sessionWriteTargets).toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/^session_write_targets_failed:/) });
  });

  describe('branches that cannot locate session or project scope', () => {
    const cases: readonly { label: string; reason: (h: HostCase) => string; run: (h: HostCase, s: { workspaceDir: string; projectDir: string }) => Ctx }[] = [
      { label: 'blank session id', reason: () => 'session_id_invalid', run: (h, s) => run(h, s, { sessionId: ' ' }) },
      { label: 'provider disabled', reason: (h) => h.disabledReason, run: (h, s) => run(h, s, {}, 'src/cur.ts', h.make({ ...s, enabled: false })) },
      { label: 'workspace mismatch', reason: () => 'workspace_scope_mismatch', run: (h, s) => run(h, s, { workspaceDir: s.projectDir }) },
      { label: 'tool scope mismatch', reason: (h) => h.scopeMismatchReason, run: (h, s) => run(h, s, { toolName: 'other_tool' }) },
      { label: 'invalid cutoff', reason: () => 'history_cutoff_invalid', run: (h, s) => run(h, s, {}, 'src/cur.ts', h.make({ ...s, cutoffAt: new Date(Number.NaN) })) },
    ];
    it.each(cases)('$label → unavailable with the same structured reason as the history', (c) => {
      const s = setup();
      writeRow(s.db!, host, s.projectDir, 'src/a.ts');
      s.db!.close();
      const ctx = c.run(host, s);
      expect(ctx.history.unavailableReason).toBe(c.reason(host));
      expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'unavailable', reason: c.reason(host) });
    });
  });

  it('cross-host consistency: the shared fixture yields the shared lower bound', () => {
    const s = setup();
    for (const row of CONSISTENCY_ROWS) {
      if (row.kind === 'write') writeRow(s.db!, host, s.projectDir, row.filePath ?? '', row.outcome);
    }
    s.db!.close();
    const ctx = run(host, s, {}, CONSISTENCY_CURRENT_TARGET);
    expect(ctx.facts.sessionWriteTargets).toMatchObject({ status: 'available', lowerBound: CONSISTENCY_EXPECTED_LOWER_BOUND });
  });
});

describe('workbuddy provider: branches specific to its attribution and project scope', () => {
  const host = HOSTS[1]!;

  it('missing project scope → unavailable with the project-scope reason', () => {
    const s = setup();
    s.db!.close();
    const provider = createWorkbuddyRuleContextProvider({
      workspaceDir: s.workspaceDir, enabled: true, cutoffAt: CUTOFF, currentToolCallId: 'current-call', toolSemantics: WORKBUDDY_TOOL_SEMANTICS,
    });
    const ctx = run(host, s, {}, 'src/cur.ts', provider);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'unavailable', reason: 'workbuddy_project_scope_unavailable' });
  });

  it('foreign-host rows make the history unavailable but never inflate the bound (only proven WorkBuddy rows count)', () => {
    const s = setup();
    writeRow(s.db!, host, s.projectDir, 'src/a.ts');
    writeRow(s.db!, host, s.projectDir, 'src/foreign.ts', 'success', { hostKind: 'codex' });
    writeRow(s.db!, host, s.projectDir, 'src/legacy.ts', 'success', { hostKind: null });
    s.db!.close();
    const ctx = run(host, s);
    expect(ctx.history.status).toBe('unavailable');
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 2, includesCurrent: true });
  });
});
