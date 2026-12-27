/**
 * pd mode declare | waive | show — real Commander registration and handler behavior
 * (SPEC-PD-RULE-POLICY-001 v0.4 Requirement 4, 5.5; design.md §3, P-10).
 *
 * Every command runs through a real Commander program built by registerModeCommand and
 * driven by parseAsync, against a real state.db and trajectory.db in a temp governance
 * workspace. Every refusal test also proves the Mode_Store row count did not change (cli-5).
 * Policy-dependent paths (waivers, required follow-up answers) inject the seam through the
 * exported handlers, because phase 2 has no active RulePolicyV2.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteActivationStateStore, SqliteConnection, SqlitePIArtifactStore } from '@principles/core/runtime';
import { addPrincipleToLedger, type LedgerPrinciple } from '@principles/core/principle-tree-ledger';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  MODE_DECLARATION_MAX_BYTES,
  ModeDeclarationStoreError,
  SqliteModeDeclarationStore,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { handleModeDeclare, handleModeWaive, registerModeCommand } from '../mode.js';
import type { ModePolicySeam } from '../mode-rule-policy-seam.js';

const SESSION = 'session-1';
const SECRET = 'sk-abcdefghijklmnopqrstuvwx';
const REASON = 'This rule does not apply here because the change only touches docs.';
const NOW = new Date('2026-12-05T10:00:00.000Z');

interface RunResult {
  stdout: string[];
  stderr: string[];
  exitCode: number | undefined;
}

let gov = '';
let project = '';
let outside = '';
let stdout: string[] = [];
let stderr: string[] = [];

function numericExitCode(): number | undefined {
  const code: unknown = process.exitCode;
  return typeof code === 'number' ? code : undefined;
}

function freshProgram(): Command {
  const program = new Command();
  program.name('pd').exitOverride().configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
  registerModeCommand(program);
  return program;
}

async function run(args: string[]): Promise<RunResult> {
  stdout = [];
  stderr = [];
  process.exitCode = undefined;
  await freshProgram().parseAsync(['node', 'pd', 'mode', ...args]);
  const result = { stdout: [...stdout], stderr: [...stderr], exitCode: numericExitCode() };
  process.exitCode = undefined;
  return result;
}

/** Runs a handler directly (to inject a policy seam) and captures the same output. */
async function capture(action: () => Promise<void>): Promise<RunResult> {
  stdout = [];
  stderr = [];
  process.exitCode = undefined;
  await action();
  const result = { stdout: [...stdout], stderr: [...stderr], exitCode: numericExitCode() };
  process.exitCode = undefined;
  return result;
}

function parseOnly(result: RunResult): Record<string, unknown> {
  expect(result.stdout).toHaveLength(1);
  const parsed: unknown = JSON.parse(result.stdout[0] ?? '');
  expect(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)).toBe(true);
  return parsed as Record<string, unknown>;
}

function rowCount(): number {
  const db = new Database(resolveStateDbPath(gov), { readonly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM mode_declarations').get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function seedTrajectory(sessions: { id: string; hostKind?: string }[], workspace = gov): void {
  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspace)), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(workspace));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    db.exec(`CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      host_kind TEXT,
      tool_name TEXT,
      outcome TEXT,
      params_json TEXT,
      project_dir TEXT,
      created_at TEXT
    )`);
    for (const session of sessions) {
      db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run(session.id, NOW.toISOString(), NOW.toISOString());
      if (session.hostKind !== undefined) db.prepare('INSERT INTO tool_calls (session_id, host_kind) VALUES (?, ?)').run(session.id, session.hostKind);
    }
  } finally {
    db.close();
  }
}

function scopeDeclaration(extra: Record<string, unknown> = {}, decisionBasis?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 2,
    situation: { class: 'substantial', reason: 'multi-file change' },
    mode: 'plan',
    acts: { scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] }, ...extra },
    decisionBasis: decisionBasis ?? {
      principles: [],
      rationale: 'Scoped edit touches only src/a.ts with no extra side effects.',
    },
  };
}

function makeLedgerPrinciple(id: string, status: LedgerPrinciple['status'], text = `Principle ${id}`): LedgerPrinciple {
  return {
    id,
    version: 1,
    text,
    triggerPattern: 'when editing code',
    action: 'verify first',
    status,
    priority: 'P1',
    scope: 'general',
    evaluability: 'manual_only',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    derivedFromPainIds: [],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
}

async function seedPromptActivation(input: {
  activationId: string;
  artifactId: string;
  targetRef: string;
  sourcePrincipleId?: string;
  contentJson: Record<string, unknown>;
}): Promise<void> {
  const connection = new SqliteConnection(gov);
  try {
    await new SqlitePIArtifactStore(connection).upsertArtifact({
      artifactId: input.artifactId,
      artifactKind: 'principle',
      sourceTaskId: `task-${input.artifactId}`,
      sourcePrincipleId: input.sourcePrincipleId,
      sourceRuleId: undefined,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify(input.contentJson),
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId: input.activationId,
      idempotencyKey: `${input.activationId}::prompt`,
      artifactId: input.artifactId,
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: input.targetRef,
      activatedAt: NOW.toISOString(),
      deactivatedAt: null,
    });
  } finally {
    connection.close();
  }
}

/** Writes a declaration under the project and returns its project-relative path. */
function writeDeclaration(name: string, content: unknown, dir = '.principles/modes'): string {
  const relative = `${dir}/${name}`;
  const absolute = path.join(project, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return relative;
}

function declareArgs(file: string, extra: string[] = []): string[] {
  return ['declare', '--workspace', gov, '--project', project, '--session', SESSION, '--file', file, ...extra];
}

function seedToolRows(rows: readonly { toolName: string; outcome: string; params?: Record<string, unknown>; createdAt: string; projectDir?: string; hostKind?: string }[]): void {
  const db = new Database(resolveTrajectoryDbPath(gov));
  try {
    const insert = db.prepare(`INSERT INTO tool_calls
      (session_id, host_kind, tool_name, outcome, params_json, project_dir, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows) {
      insert.run(
        SESSION,
        row.hostKind ?? 'codex',
        row.toolName,
        row.outcome,
        JSON.stringify(row.params ?? {}),
        row.projectDir ?? project,
        row.createdAt,
      );
    }
  } finally {
    db.close();
  }
}

function waiveArgs(extra: string[] = []): string[] {
  return ['waive', '--workspace', gov, '--project', project, '--session', SESSION, '--rule', 'rule-a', '--reason', REASON, ...extra];
}

const allActsEmpty = { clarify: [], investigate: [], weigh: [], anticipate: [], diagnose: [], scope: [], verify: [], escalate: [] };

function waiverSeam(quota: number): ModePolicySeam {
  return {
    loadRequiredCustomCheckIds: () => undefined,
    loadWaiverPolicy: ({ ruleId }) => (ruleId === 'rule-a'
      ? { quota, obligationLabel: { 'zh-CN': '先查证再改动', en: 'investigate before changing' } }
      : null),
  };
}

beforeEach(() => {
  gov = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-gov-'));
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-proj-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-out-'));
  const connection = new SqliteConnection(gov);
  connection.getDb();
  connection.close();
  seedTrajectory([{ id: SESSION, hostKind: 'codex' }]);
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit must not be called by pd mode'); });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const dir of [gov, project, outside]) fs.rmSync(dir, { recursive: true, force: true });
});

describe('pd mode — command registration (cli-7)', () => {
  it('registers declare, waive and show with the documented options and no negated flags (cli-3)', () => {
    const program = freshProgram();
    const mode = program.commands.find((c) => c.name() === 'mode');
    expect(mode?.commands.map((c) => c.name()).sort()).toEqual(['declare', 'show', 'waive']);
    const longs = (name: string): string[] => (mode?.commands.find((c) => c.name() === name)?.options ?? []).map((o) => o.long ?? '');
    expect(longs('declare')).toEqual(expect.arrayContaining(['--workspace', '--project', '--session', '--file', '--host', '--json']));
    expect(longs('waive')).toEqual(expect.arrayContaining(['--workspace', '--project', '--session', '--rule', '--reason', '--reason-file', '--lang', '--json']));
    expect(longs('show')).toEqual(expect.arrayContaining(['--workspace', '--session', '--json']));
    for (const name of ['declare', 'waive', 'show']) expect(longs(name).filter((l) => l.startsWith('--no-'))).toEqual([]);
  });

  it('rejects a negated flag at the real parser instead of ignoring it', async () => {
    await expect(run(['show', '--workspace', gov, '--no-json'])).rejects.toThrow(/unknown option/);
    expect(rowCount()).toBe(0);
  });

  it('is registered in the production program (pd mode ... is reachable)', async () => {
    const { program } = await import('../../program.js');
    const mode = program.commands.find((c) => c.name() === 'mode');
    expect(mode?.commands.map((c) => c.name()).sort()).toEqual(['declare', 'show', 'waive']);
  });
});

describe('pd mode declare', () => {
  it('records a single-act declaration and prints exactly one JSON object', async () => {
    const file = writeDeclaration('plan.json', scopeDeclaration());
    const result = await run(declareArgs(file, ['--json']));
    const out = parseOnly(result);
    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toEqual([]);
    expect(out).toMatchObject({
      status: 'declared',
      revision: 1,
      acts: ['scope'],
      scope: ['src/a.ts'],
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
    });
    expect(out.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(rowCount()).toBe(1);
  });

  it('records a multi-act declaration and allocates the next revision', async () => {
    await run(declareArgs(writeDeclaration('one.json', scopeDeclaration()), ['--json']));
    const multi = scopeDeclaration({ investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] } });
    const out = parseOnly(await run(declareArgs(writeDeclaration('two.json', multi), ['--json'])));
    expect(out).toMatchObject({ status: 'declared', revision: 2 });
    expect(out.acts).toEqual(expect.arrayContaining(['investigate', 'scope']));
    expect(rowCount()).toBe(2);
  });

  it('computes, stores and prints Requirement 18 cross-check scores from the session trajectory', async () => {
    seedToolRows([
      { toolName: 'edit', outcome: 'success', params: { path: 'src/a.ts' }, createdAt: '2026-12-08T10:00:01.000Z' },
      { toolName: 'read', outcome: 'success', params: { path: 'src/read.ts' }, createdAt: '2026-12-08T10:00:02.000Z' },
      { toolName: 'bash', outcome: 'success', params: { command: 'npm test -- --run' }, createdAt: '2026-12-08T10:00:03.000Z' },
      { toolName: 'write', outcome: 'success', params: { path: '.principles/modes/evidence.json' }, createdAt: '2026-12-08T10:00:04.000Z' },
      // Same session but wrong project/host rows must not corroborate this declaration.
      { toolName: 'read', outcome: 'success', params: { path: 'src/missed.ts' }, createdAt: '2026-12-08T10:00:05.000Z', projectDir: outside },
      { toolName: 'bash', outcome: 'success', params: { command: 'npm run build' }, createdAt: '2026-12-08T10:00:06.000Z', hostKind: 'workbuddy' },
    ]);
    const declaration = scopeDeclaration({
      investigate: {
        findings: [
          { fact: 'read evidence', evidence: 'src/read.ts:10', verified: true },
          { fact: 'uncorroborated evidence', evidence: 'src/missed.ts', verified: true },
        ],
        existing: ['x'],
        affected: ['y'],
      },
      verify: { checks: [{ what: 'tests', how: 'npm test', result: 'pass' }], gaps: [] },
    });
    const out = parseOnly(await run(declareArgs(writeDeclaration('evidence.json', declaration), ['--host', 'codex', '--json'])));
    expect(out).toMatchObject({
      status: 'declared',
      crossCheck: {
        acts: {
          investigate: { kind: 'reference', score: 0.5 },
          verify: { kind: 'command', score: 1 },
        },
        principles: { status: 'checked', entries: [] },
      },
    });

    const db = new Database(resolveStateDbPath(gov), { readonly: true });
    try {
      const row = db.prepare('SELECT cross_check_json FROM mode_declarations').get() as { cross_check_json: string | null };
      expect(JSON.parse(row.cross_check_json ?? 'null')).toEqual(out.crossCheck);
    } finally {
      db.close();
    }
  });

  it('prints readable text on stdout without --json', async () => {
    const result = await run(declareArgs(writeDeclaration('plan.json', scopeDeclaration())));
    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toEqual([]);
    expect(result.stdout.join('\n')).toContain('Declared revision 1');
  });

  it('applies the host from --host, then the trajectory, and refuses an unattributed session', async () => {
    seedTrajectory([{ id: 'codex-session', hostKind: 'codex' }, { id: 'blank-session' }]);
    const file = writeDeclaration('plan.json', scopeDeclaration());
    const fromTrajectory = parseOnly(await run(['declare', '--workspace', gov, '--project', project, '--session', 'codex-session', '--file', file, '--json']));
    expect(fromTrajectory).toMatchObject({ hostKind: 'codex', hostKindSource: 'trajectory' });
    const fromFlag = parseOnly(await run(declareArgs(file, ['--host', 'workbuddy', '--json'])));
    expect(fromFlag).toMatchObject({ hostKind: 'workbuddy', hostKindSource: 'flag' });
    const unattributed = parseOnly(await run(['declare', '--workspace', gov, '--project', project, '--session', 'blank-session', '--file', file, '--json']));
    expect(unattributed).toMatchObject({ status: 'refused', reason: 'host_unattributed' });
  });

  it('refuses an unknown --host and an ambiguous trajectory host without writing', async () => {
    seedTrajectory([{ id: 'mixed', hostKind: 'codex' }]);
    const extra = new Database(resolveTrajectoryDbPath(gov));
    extra.prepare('INSERT INTO tool_calls (session_id, host_kind) VALUES (?, ?)').run('mixed', 'workbuddy');
    extra.close();
    const file = writeDeclaration('plan.json', scopeDeclaration());
    const bad = parseOnly(await run(declareArgs(file, ['--host', 'vim', '--json'])));
    expect(bad).toMatchObject({ status: 'refused', reason: 'host_invalid' });
    const ambiguous = parseOnly(await run(['declare', '--workspace', gov, '--project', project, '--session', 'mixed', '--file', file, '--json']));
    expect(ambiguous).toMatchObject({ status: 'refused', reason: 'host_ambiguous' });
    expect(rowCount()).toBe(0);
  });

  it('does not echo declaration text in a JSON syntax error', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    const file = writeDeclaration('broken.json', `{"version":1,"situation":"${secret}",}`);
    const out = parseOnly(await run(declareArgs(file, ['--json'])));
    expect(out).toMatchObject({ status: 'refused', reason: 'declaration_json_invalid' });
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(rowCount()).toBe(0);
  });

  it('redacts secrets: nothing secret is read back through show or found in the table', async () => {
    const declaration = scopeDeclaration();
    declaration.situation = { class: 'substantial', reason: `token ${SECRET} was in the log` };
    const declared = parseOnly(await run(declareArgs(writeDeclaration('plan.json', declaration), ['--json'])));
    expect(declared.status).toBe('declared');
    const shown = await run(['show', '--workspace', gov, '--session', SESSION, '--json']);
    expect(shown.stdout.join('\n')).not.toContain(SECRET);
    expect(shown.stdout.join('\n')).toContain('REDACTED');
    const db = new Database(resolveStateDbPath(gov), { readonly: true });
    const stored = db.prepare('SELECT content_json FROM mode_declarations').all().map((r) => JSON.stringify(r)).join('');
    db.close();
    expect(stored).not.toContain(SECRET);
  });

  describe('refusals write nothing and carry reason + nextAction (cli-5, cli-6)', () => {
    async function expectRefused(args: string[], reason: string): Promise<Record<string, unknown>> {
      const before = rowCount();
      const result = await run([...args, '--json']);
      const out = parseOnly(result);
      expect(out).toMatchObject({ status: 'refused', reason });
      expect(typeof out.nextAction === 'string' && out.nextAction.length > 0).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(rowCount()).toBe(before);
      return out;
    }

    it('missing_argument names every missing flag', async () => {
      const out = await expectRefused(['declare', '--workspace', gov, '--session', SESSION], 'missing_argument');
      expect(String(out.detail)).toContain('--project');
      expect(String(out.detail)).toContain('--file');
    });

    it('declaration_file_outside_modes_dir: wrong directory, wrong extension, traversal', async () => {
      await expectRefused(declareArgs(writeDeclaration('plan.json', scopeDeclaration(), '.principles')), 'declaration_file_outside_modes_dir');
      await expectRefused(declareArgs(writeDeclaration('plan.txt', scopeDeclaration())), 'declaration_file_outside_modes_dir');
      fs.writeFileSync(path.join(outside, 'escape.json'), JSON.stringify(scopeDeclaration()));
      await expectRefused(declareArgs(path.join('.principles', 'modes', '..', '..', '..', path.basename(outside), 'escape.json')), 'declaration_file_outside_modes_dir');
      await expectRefused(declareArgs(path.join(outside, 'escape.json')), 'declaration_file_outside_modes_dir');
    });

    it('declaration_file_outside_modes_dir: a junction inside modes/ that points outside', async () => {
      fs.writeFileSync(path.join(outside, 'decl.json'), JSON.stringify(scopeDeclaration()));
      fs.mkdirSync(path.join(project, '.principles', 'modes'), { recursive: true });
      fs.symlinkSync(outside, path.join(project, '.principles', 'modes', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      await expectRefused(declareArgs('.principles/modes/link/decl.json'), 'declaration_file_outside_modes_dir');
    });

    it('declaration_file_outside_modes_dir: a file symlink inside modes/ that points outside', async (ctx) => {
      fs.writeFileSync(path.join(outside, 'decl.json'), JSON.stringify(scopeDeclaration()));
      fs.mkdirSync(path.join(project, '.principles', 'modes'), { recursive: true });
      try {
        fs.symlinkSync(path.join(outside, 'decl.json'), path.join(project, '.principles', 'modes', 'link.json'), 'file');
      } catch (error) {
        const code = error instanceof Error && Object.hasOwn(error, 'code') ? Reflect.get(error, 'code') : undefined;
        // Creating a file symlink needs a privilege on Windows; without it only the junction case above can run here.
        if (code === 'EPERM' || code === 'EACCES') return ctx.skip();
        throw error;
      }
      await expectRefused(declareArgs('.principles/modes/link.json'), 'declaration_file_outside_modes_dir');
    });

    it('declaration_file_unreadable: the declaration file does not exist', async () => {
      await expectRefused(declareArgs('.principles/modes/missing.json'), 'declaration_file_unreadable');
    });

    it('declaration_too_large: over 32KB is refused before it is parsed', async () => {
      const padded = scopeDeclaration();
      padded.mode = 'x'.repeat(40 * 1024);
      await expectRefused(declareArgs(writeDeclaration('big.json', padded)), 'declaration_too_large');
    });

    it('declaration_json_invalid', async () => {
      await expectRefused(declareArgs(writeDeclaration('bad.json', '{ not json')), 'declaration_json_invalid');
    });

    it('session_id_invalid: placeholder, padded and empty session ids', async () => {
      const file = writeDeclaration('plan.json', scopeDeclaration());
      for (const session of ['unknown', 'openclaw:session-unavailable', ' padded ']) {
        await expectRefused(['declare', '--workspace', gov, '--project', project, '--session', session, '--file', file], 'session_id_invalid');
      }
      await expectRefused(['declare', '--workspace', gov, '--project', project, '--session', '  ', '--file', file], 'missing_argument');
    });

    it('declaration_schema_invalid lists the offending field paths', async () => {
      const bad = scopeDeclaration();
      bad.acts = {};
      const out = await expectRefused(declareArgs(writeDeclaration('bad.json', bad)), 'declaration_schema_invalid');
      expect(JSON.stringify(out.errors)).toContain('"path":"acts"');
    });

    it('declaration_schema_invalid names a follow-up answer the active rules require but the declaration lacks', async () => {
      const seam: ModePolicySeam = {
        loadRequiredCustomCheckIds: () => ({ ...allActsEmpty, investigate: ['q-check'] }),
        loadWaiverPolicy: () => null,
      };
      const investigate = { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] };
      const file = writeDeclaration('plan.json', scopeDeclaration({ investigate }));
      const refused = await capture(() => handleModeDeclare({ workspace: gov, project, session: SESSION, file, json: true }, { seam }));
      const out = parseOnly(refused);
      expect(out).toMatchObject({ status: 'refused', reason: 'declaration_schema_invalid' });
      expect(JSON.stringify(out.errors)).toContain('q-check');
      expect(refused.exitCode).toBe(1);
      expect(rowCount()).toBe(0);
      const answered = writeDeclaration('answered.json', scopeDeclaration({ investigate: { ...investigate, customAnswers: { 'q-check': 'checked the callers' } } }));
      const ok = parseOnly(await capture(() => handleModeDeclare({ workspace: gov, project, session: SESSION, file: answered, json: true }, { seam })));
      expect(ok).toMatchObject({ status: 'declared', revision: 1 });
    });

    it('rule_policy_unavailable: a failing policy read is a refusal, not "no rules"', async () => {
      const seam: ModePolicySeam = {
        loadRequiredCustomCheckIds: () => { throw new Error('policy store unreadable'); },
        loadWaiverPolicy: () => null,
      };
      const file = writeDeclaration('plan.json', scopeDeclaration());
      const out = parseOnly(await capture(() => handleModeDeclare({ workspace: gov, project, session: SESSION, file, json: true }, { seam })));
      expect(out).toMatchObject({ status: 'refused', reason: 'rule_policy_unavailable' });
      expect(String(out.detail)).toContain('policy store unreadable');
      expect(rowCount()).toBe(0);
    });

    it('session_not_found: unknown session, and a governance workspace without trajectory.db', async () => {
      const file = writeDeclaration('plan.json', scopeDeclaration());
      const unknown = await expectRefused(['declare', '--workspace', gov, '--project', project, '--session', 'ghost', '--file', file], 'session_not_found');
      expect(String(unknown.detail)).toContain('session_not_present_in_trajectory');
      fs.rmSync(path.join(gov, '.state'), { recursive: true, force: true });
      const noDb = await expectRefused(declareArgs(file), 'session_not_found');
      expect(String(noDb.detail)).toContain('trajectory_db_missing');
    });

    it('store_unavailable: no state.db is created by a failed declare', async () => {
      const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-bare-'));
      try {
        seedTrajectory([{ id: SESSION }], bare);
        const file = writeDeclaration('plan.json', scopeDeclaration());
        const out = parseOnly(await run(['declare', '--workspace', bare, '--project', project, '--session', SESSION, '--file', file, '--host', 'codex', '--json']));
        expect(out).toMatchObject({ status: 'refused', reason: 'store_unavailable' });
        expect(String(out.nextAction)).toContain('pd runtime init');
        expect(fs.existsSync(resolveStateDbPath(bare))).toBe(false);
      } finally {
        fs.rmSync(bare, { recursive: true, force: true });
      }
    });
  });

  it('text-mode refusal goes to stderr only, with reason and next action, and exit code 1', async () => {
    const result = await run(declareArgs(writeDeclaration('bad.json', '{ not json')));
    expect(result.stdout).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toContain('declaration_json_invalid');
    expect(result.stderr.join('\n')).toContain('→');
  });

  it('JSON-mode refusal is a single stdout object and exit code 1', async () => {
    const result = await run(declareArgs(writeDeclaration('bad.json', '{ not json'), ['--json']));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toEqual([]);
    expect(parseOnly(result).status).toBe('refused');
  });

  it('a refusal ends the command: with process.exit stubbed to do nothing, nothing runs afterwards (cli-2)', async () => {
    vi.mocked(process.exit).mockImplementation((() => undefined) as never);
    const before = rowCount();
    const file = writeDeclaration('plan.json', scopeDeclaration());
    for (const args of [
      declareArgs('.principles/modes/missing.json', ['--json']),
      ['declare', '--workspace', gov, '--project', project, '--session', 'unknown', '--file', file, '--json'],
      ['declare', '--workspace', gov, '--project', project, '--session', 'ghost', '--file', file, '--json'],
      ['declare', '--workspace', gov, '--json'],
      waiveArgs(['--json']),
    ]) {
      const result = await run(args);
      expect(parseOnly(result).status).toBe('refused');
      expect(rowCount()).toBe(before);
    }
    expect(process.exit).not.toHaveBeenCalled();
  });
});

describe('pd mode waive (phase 2: no active RulePolicyV2)', () => {
  it('always refuses with waiver_not_allowed, with the P-10 text and a declare hint, writing nothing', async () => {
    const zh = parseOnly(await run(waiveArgs(['--json'])));
    expect(zh).toMatchObject({ status: 'refused', reason: 'waiver_not_allowed' });
    expect(String(zh.nextAction)).toContain('这条规则不允许申辩。请完成要求的步骤并登记：pd mode declare --workspace');
    expect(String(zh.nextAction)).toContain(`--session "${SESSION}"`);
    expect(String(zh.nextAction)).toContain('--file ".principles/modes/mode-session-.json"');
    const en = parseOnly(await run(waiveArgs(['--lang', 'en', '--json'])));
    expect(String(en.nextAction)).toContain('This rule does not allow waivers. Complete the required steps and declare: pd mode declare');
    expect(rowCount()).toBe(0);
  });

  it('refuses a bad --lang, missing flags, placeholder sessions and unknown sessions before the policy is consulted', async () => {
    expect(parseOnly(await run(waiveArgs(['--lang', 'fr', '--json'])))).toMatchObject({ reason: 'lang_invalid' });
    expect(parseOnly(await run(['waive', '--workspace', gov, '--json']))).toMatchObject({ reason: 'missing_argument' });
    expect(parseOnly(await run(['waive', '--workspace', gov, '--project', project, '--session', 'unknown', '--rule', 'r', '--reason', REASON, '--json']))).toMatchObject({ reason: 'session_id_invalid' });
    expect(parseOnly(await run(['waive', '--workspace', gov, '--project', project, '--session', 'ghost', '--rule', 'r', '--reason', REASON, '--json']))).toMatchObject({ reason: 'session_not_found' });
    expect(rowCount()).toBe(0);
  });
});

describe('pd mode waive (injected policy seam)', () => {
  const waive = (extra: Partial<Parameters<typeof handleModeWaive>[0]>, seam: ModePolicySeam): Promise<RunResult> => capture(() => handleModeWaive(
    { workspace: gov, project, session: SESSION, rule: 'rule-a', reason: REASON, json: true, ...extra },
    { seam, now: () => NOW },
  ));

  it('records waivers up to the quota, then refuses with the exhausted text', async () => {
    const seam = waiverSeam(2);
    const first = parseOnly(await waive({}, seam));
    expect(first).toMatchObject({ status: 'waived', ruleId: 'rule-a', revision: 1, remaining: 1 });
    expect(first.message).toBe('已记录申辩。本次「先查证再改动」不再要求，理由会交给 Owner 审阅。本会话该规则还剩 1 次申辩。');
    const second = parseOnly(await waive({ lang: 'en' }, seam));
    expect(second).toMatchObject({ status: 'waived', revision: 2, remaining: 0 });
    expect(second.message).toBe('Waiver recorded. "investigate before changing" is not required this time; the Owner will review your reason. 0 waiver(s) left for this rule in this session.');
    expect(rowCount()).toBe(2);

    const third = await waive({}, seam);
    const out = parseOnly(third);
    expect(out).toMatchObject({ status: 'refused', reason: 'waiver_quota_exhausted' });
    expect(String(out.nextAction)).toContain('本会话该规则的申辩次数已用完。请完成要求的步骤并登记：pd mode declare');
    expect(third.exitCode).toBe(1);
    expect(rowCount()).toBe(2);
    const en = parseOnly(await waive({ lang: 'en' }, seam));
    expect(String(en.nextAction)).toContain('No waivers left for this rule in this session. Complete the required steps and declare: pd mode declare');
  });

  it('prints the success text without --json and nothing on stderr', async () => {
    const result = await waive({ json: false }, waiverSeam(1));
    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toEqual([]);
    expect(result.stdout).toEqual(['已记录申辩。本次「先查证再改动」不再要求，理由会交给 Owner 审阅。本会话该规则还剩 0 次申辩。']);
  });

  it('checks the rule first, then the quota, then the reason', async () => {
    const seam = waiverSeam(1);
    const short = 'too short';
    // Unknown rule beats a short reason.
    expect(parseOnly(await waive({ rule: 'rule-zzz', reason: short }, seam))).toMatchObject({ reason: 'waiver_not_allowed' });
    // Short reason on an allowed rule with quota left.
    const badReason = parseOnly(await waive({ reason: short }, seam));
    expect(badReason).toMatchObject({ reason: 'waiver_reason_invalid' });
    expect(JSON.stringify(badReason.errors)).toContain('"path":"reason"');
    expect(rowCount()).toBe(0);
    // Quota exhausted beats a short reason.
    expect(parseOnly(await waive({}, seam)).status).toBe('waived');
    expect(parseOnly(await waive({ reason: short }, seam))).toMatchObject({ reason: 'waiver_quota_exhausted' });
    expect(rowCount()).toBe(1);
  });

  it('refuses a waiver whose rule id is malformed with waiver_rule_id_invalid', async () => {
    const seam: ModePolicySeam = {
      loadRequiredCustomCheckIds: () => undefined,
      loadWaiverPolicy: () => ({ quota: 1, obligationLabel: { 'zh-CN': 'x', en: 'x' } }),
    };
    expect(parseOnly(await waive({ rule: 'bad rule!' }, seam))).toMatchObject({ reason: 'waiver_rule_id_invalid' });
    expect(rowCount()).toBe(0);
  });

  it('a policy read failure is rule_policy_unavailable, not waiver_not_allowed', async () => {
    const seam: ModePolicySeam = { loadRequiredCustomCheckIds: () => undefined, loadWaiverPolicy: () => { throw new Error('policy store unreadable'); } };
    expect(parseOnly(await waive({}, seam))).toMatchObject({ reason: 'rule_policy_unavailable' });
    expect(rowCount()).toBe(0);
  });

  it('waivers and declarations share one revision sequence and show lists both', async () => {
    await run(declareArgs(writeDeclaration('plan.json', scopeDeclaration()), ['--json']));
    const waived = parseOnly(await waive({}, waiverSeam(1)));
    expect(waived.revision).toBe(2);
    const shown = parseOnly(await run(['show', '--workspace', gov, '--session', SESSION, '--json']));
    const sessions = shown.sessions as { records: Record<string, unknown>[] }[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.records.map((r) => r.recordKind)).toEqual(['declaration', 'waiver']);
    expect(sessions[0]?.records[1]).toMatchObject({ ruleId: 'rule-a', reason: REASON });
  });
});

/**
 * RulePolicy audit R1: free text on a command line is read differently by every shell
 * (PowerShell drops the quotes of an argument without a space; cmd.exe then acts on
 * `( ) & < >`), so a waiver reason travels in a file under the same never-blocked
 * directory, and with the same containment and size checks, as a declaration.
 */
describe('pd mode show (read-only)', () => {
  it('reports an empty store', async () => {
    expect(parseOnly(await run(['show', '--workspace', gov, '--json']))).toEqual({ status: 'ok', sessions: [] });
    const text = await run(['show', '--workspace', gov]);
    expect(text.stdout.join('\n')).toContain('No mode declarations or waivers recorded.');
    expect(parseOnly(await run(['show', '--workspace', gov, '--session', 'nobody', '--json']))).toEqual({ status: 'ok', sessions: [] });
  });

  it('lists recent sessions and one session in detail, without changing the store', async () => {
    await run(declareArgs(writeDeclaration('plan.json', scopeDeclaration()), ['--json']));
    const list = parseOnly(await run(['show', '--workspace', gov, '--json']));
    expect(list).toMatchObject({ status: 'ok', sessions: [{ hostSessionId: SESSION, recordCount: 1, latestRevision: 1 }] });
    const detail = parseOnly(await run(['show', '--workspace', gov, '--session', SESSION, '--json']));
    const sessions = detail.sessions as { records: Record<string, unknown>[] }[];
    expect(sessions[0]?.records[0]).toMatchObject({ recordKind: 'declaration', revision: 1, acts: ['scope'], scope: ['src/a.ts'], situationClass: 'substantial', mode: 'plan' });
    expect(sessions[0]?.records[0]?.declaration).toBeDefined();
    const text = await run(['show', '--workspace', gov, '--session', SESSION]);
    expect(text.stdout.join('\n')).toContain('declaration [substantial] plan: scope');
    expect(rowCount()).toBe(1);
  });

  it('lists at most 20 recent sessions', async () => {
    const connection = new SqliteConnection(gov);
    const store = new SqliteModeDeclarationStore(connection);
    for (let i = 0; i < 25; i += 1) {
      store.declare({ hostKind: 'codex', projectWorkspacePath: project, hostSessionId: `bulk-${i}`, declaration: scopeDeclaration(), now: new Date(NOW.getTime() + i * 1000) });
    }
    connection.close();
    const list = parseOnly(await run(['show', '--workspace', gov, '--json']));
    const sessions = list.sessions as { hostSessionId: string }[];
    expect(sessions).toHaveLength(20);
    expect(sessions[0]?.hostSessionId).toBe('bulk-24');
  });

  it('refuses a missing workspace, a placeholder session, and an uninitialized governance workspace without creating state.db', async () => {
    expect(parseOnly(await run(['show', '--json']))).toMatchObject({ status: 'refused', reason: 'missing_argument' });
    expect(parseOnly(await run(['show', '--workspace', gov, '--session', 'unknown', '--json']))).toMatchObject({ reason: 'session_id_invalid' });
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-bare-'));
    try {
      const out = parseOnly(await run(['show', '--workspace', bare, '--json']));
      expect(out).toMatchObject({ status: 'refused', reason: 'store_unavailable' });
      expect(fs.existsSync(resolveStateDbPath(bare))).toBe(false);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

// ── Task 8.2: refusal matrix, strict JSON, parsing, filesystem safety ────────

type Invoke = (json: boolean) => Promise<RunResult>;

interface MatrixCase {
  name: string;
  reason: string;
  /** Prepares files and state inside the test (after beforeEach) and returns the command to run. */
  build: () => Invoke | Promise<Invoke>;
  /** Store write attempts per run; 1 when the store itself is what refuses (default 0). */
  storeCalls?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** stdout, trimmed, must parse as exactly one JSON object and be nothing else (cli-1). */
function strictJson(result: RunResult): Record<string, unknown> {
  expect(result.stdout).toHaveLength(1);
  const text = (result.stdout[0] ?? '').trim();
  const parsed: unknown = JSON.parse(text);
  if (!isPlainRecord(parsed)) throw new Error(`stdout is not a JSON object: ${text}`);
  // Re-serializing must reproduce stdout exactly, so nothing but the object was printed.
  expect(JSON.stringify(parsed, null, 2)).toBe(text);
  return parsed;
}

function writeSpies(): { declare: ReturnType<typeof vi.spyOn>; waive: ReturnType<typeof vi.spyOn> } {
  return {
    declare: vi.spyOn(SqliteModeDeclarationStore.prototype, 'declare'),
    waive: vi.spyOn(SqliteModeDeclarationStore.prototype, 'waive'),
  };
}

function seedMixedSession(id: string): void {
  seedTrajectory([{ id, hostKind: 'codex' }]);
  const db = new Database(resolveTrajectoryDbPath(gov));
  try {
    db.prepare('INSERT INTO tool_calls (session_id, host_kind) VALUES (?, ?)').run(id, 'workbuddy');
  } finally {
    db.close();
  }
}

/**
 * Runs one refusal in --json and in text mode and checks the whole failure contract:
 * one strict JSON object on stdout (json) or stderr only (text), exit code 1, a reason and a
 * next action, the table unchanged, and the expected number of store write attempts.
 */
async function expectRefusalBothModes(reason: string, invoke: Invoke, expectedWriteCalls = 0): Promise<Record<string, unknown>> {
  const writes = writeSpies();
  writes.declare.mockClear();
  writes.waive.mockClear();
  const before = rowCount();
  const asJson = await invoke(true);
  const out = strictJson(asJson);
  expect(out).toMatchObject({ status: 'refused', reason });
  expect(typeof out.nextAction === 'string' && out.nextAction.length > 0).toBe(true);
  expect(asJson.exitCode).toBe(1);
  expect(rowCount()).toBe(before);

  const asText = await invoke(false);
  expect(asText.stdout).toEqual([]);
  expect(asText.exitCode).toBe(1);
  expect(asText.stderr).toHaveLength(1);
  expect(asText.stderr[0]).toContain(`Error: ${reason}`);
  expect(asText.stderr[0]).toContain('→');
  expect(rowCount()).toBe(before);

  // Write attempts happen only in cases that inject a failing store; each mode makes one.
  expect(writes.declare.mock.calls.length + writes.waive.mock.calls.length).toBe(expectedWriteCalls * 2);
  expect(process.exit).not.toHaveBeenCalled();
  return out;
}

function cli(args: string[]): Invoke {
  return (json) => run(json ? [...args, '--json'] : args);
}

function declareViaHandler(file: string, seam: ModePolicySeam): Invoke {
  return (json) => capture(() => handleModeDeclare({ workspace: gov, project, session: SESSION, file, json }, { seam, now: () => NOW }));
}

function waiveViaHandler(seam: ModePolicySeam, extra: Partial<Parameters<typeof handleModeWaive>[0]> = {}): Invoke {
  return (json) => capture(() => handleModeWaive(
    { workspace: gov, project, session: SESSION, rule: 'rule-a', reason: REASON, ...extra, json },
    { seam, now: () => NOW },
  ));
}

function failingDeclare(error: unknown): void {
  vi.spyOn(SqliteModeDeclarationStore.prototype, 'declare').mockImplementation(() => { throw error; });
}

function failingWaive(error: unknown): void {
  vi.spyOn(SqliteModeDeclarationStore.prototype, 'waive').mockImplementation(() => { throw error; });
}

const declareMatrix: MatrixCase[] = [
  { name: 'missing --project and --file', reason: 'missing_argument', build: () => cli(['declare', '--workspace', gov, '--session', SESSION]) },
  { name: 'unknown --host', reason: 'host_invalid', build: () => cli(declareArgs(writeDeclaration('plan.json', scopeDeclaration()), ['--host', 'vim'])) },
  { name: 'file outside .principles/modes', reason: 'declaration_file_outside_modes_dir', build: () => cli(declareArgs(writeDeclaration('plan.json', scopeDeclaration(), '.principles'))) },
  { name: 'file missing', reason: 'declaration_file_unreadable', build: () => cli(declareArgs('.principles/modes/missing.json')) },
  { name: 'declaration over 32KB', reason: 'declaration_too_large', build: () => cli(declareArgs(writeDeclaration('big.json', { ...scopeDeclaration(), mode: 'x'.repeat(40 * 1024) }))) },
  { name: 'malformed JSON', reason: 'declaration_json_invalid', build: () => cli(declareArgs(writeDeclaration('bad.json', '{ nope'))) },
  { name: 'placeholder session id', reason: 'session_id_invalid', build: () => cli(['declare', '--workspace', gov, '--project', project, '--session', 'unknown', '--file', writeDeclaration('plan.json', scopeDeclaration())]) },
  { name: 'schema violation', reason: 'declaration_schema_invalid', build: () => cli(declareArgs(writeDeclaration('bad.json', { ...scopeDeclaration(), acts: {} }))) },
  { name: 'unknown session', reason: 'session_not_found', build: () => cli(['declare', '--workspace', gov, '--project', project, '--session', 'ghost', '--file', writeDeclaration('plan.json', scopeDeclaration())]) },
  {
    name: 'trajectory names two hosts',
    reason: 'host_ambiguous',
    build: () => {
      seedMixedSession('mixed');
      return cli(['declare', '--workspace', gov, '--project', project, '--session', 'mixed', '--file', writeDeclaration('plan.json', scopeDeclaration())]);
    },
  },
  {
    name: 'active policy cannot be read',
    reason: 'rule_policy_unavailable',
    build: () => declareViaHandler(writeDeclaration('plan.json', scopeDeclaration()), {
      loadRequiredCustomCheckIds: () => { throw new Error('policy store unreadable'); },
      loadWaiverPolicy: () => null,
    }),
  },
  {
    name: 'redaction would change the declared scope',
    reason: 'sanitization_invalid',
    storeCalls: 1,
    build: () => cli(declareArgs(writeDeclaration('secret-scope.json', { ...scopeDeclaration(), acts: { scope: { inScope: [`src/${SECRET}.ts`], outOfScope: ['rest'] } } }))),
  },
];

describe('pd mode declare — every refusal, both output modes (8.2)', () => {
  it.each(declareMatrix)('$reason: $name', async ({ reason, build, storeCalls }) => {
    await expectRefusalBothModes(reason, await build(), storeCalls ?? 0);
  });

  const storeFailures: { code: ConstructorParameters<typeof ModeDeclarationStoreError>[0]; reason: string }[] = [
    { code: 'store_busy', reason: 'store_busy' },
    { code: 'revision_conflict', reason: 'revision_conflict' },
    { code: 'invocation_conflict', reason: 'invocation_conflict' },
    { code: 'record_corrupt', reason: 'record_corrupt' },
    { code: 'sanitization_invalid', reason: 'sanitization_invalid' },
    { code: 'invalid_input', reason: 'invalid_input' },
    { code: 'session_id_invalid', reason: 'session_id_invalid' },
    { code: 'declaration_invalid', reason: 'declaration_schema_invalid' },
  ];

  it.each(storeFailures)('passes the store error $code through as $reason with the store nextAction', async ({ code, reason }) => {
    failingDeclare(new ModeDeclarationStoreError(code, 'store said no', 'do the store thing'));
    const file = writeDeclaration('plan.json', scopeDeclaration());
    const out = await expectRefusalBothModes(reason, cli(declareArgs(file)), 1);
    expect(out.nextAction).toBe('do the store thing');
    expect(out.detail).toBe('store said no');
  });

  it('turns an unexpected store failure into store_write_failed', async () => {
    failingDeclare(new Error('disk full'));
    const out = await expectRefusalBothModes('store_write_failed', cli(declareArgs(writeDeclaration('plan.json', scopeDeclaration()))), 1);
    expect(out.detail).toBe('disk full');
  });

  it('stops at the first failing check: later steps never run (design.md §3 order)', async () => {
    const required = vi.fn<ModePolicySeam['loadRequiredCustomCheckIds']>(() => undefined);
    const seam: ModePolicySeam = { loadRequiredCustomCheckIds: required, loadWaiverPolicy: () => null };
    const writes = writeSpies();
    const declareWith = (opts: Partial<Parameters<typeof handleModeDeclare>[0]>): Promise<RunResult> => capture(() => handleModeDeclare(
      { workspace: gov, project, session: SESSION, file: writeDeclaration('plan.json', scopeDeclaration()), json: true, ...opts },
      { seam },
    ));
    const beforeSeam: Partial<Parameters<typeof handleModeDeclare>[0]>[] = [
      { file: undefined },
      { host: 'vim' },
      { file: writeDeclaration('plan.json', scopeDeclaration(), '.principles') },
      { file: '.principles/modes/missing.json' },
      { file: writeDeclaration('bad.json', '{ nope') },
      { session: 'unknown' },
    ];
    for (const opts of beforeSeam) {
      expect(strictJson(await declareWith(opts)).status).toBe('refused');
      expect(required).not.toHaveBeenCalled();
    }
    // The policy is read once the file and session id are fine; nothing is written when it or the next checks refuse.
    expect(strictJson(await declareWith({ file: writeDeclaration('bad2.json', { ...scopeDeclaration(), acts: {} }) }))).toMatchObject({ reason: 'declaration_schema_invalid' });
    expect(required).toHaveBeenCalledTimes(1);
    expect(strictJson(await declareWith({ session: 'ghost' }))).toMatchObject({ reason: 'session_not_found' });
    expect(required).toHaveBeenCalledTimes(2);
    expect(writes.declare).not.toHaveBeenCalled();
    expect(writes.waive).not.toHaveBeenCalled();
    expect(rowCount()).toBe(0);
  });

  it('the session id is checked after the file: a bad file wins over a bad session id', async () => {
    const out = await expectRefusalBothModes('declaration_json_invalid', cli(['declare', '--workspace', gov, '--project', project, '--session', 'unknown', '--file', writeDeclaration('bad.json', '{ nope')]));
    expect(out.reason).toBe('declaration_json_invalid');
  });
});

describe('pd mode waive — every refusal, both output modes (8.2)', () => {
  const quotaOne = waiverSeam(1);
  const waiveCases: MatrixCase[] = [
    { name: 'missing --rule and --reason', reason: 'missing_argument', build: () => cli(['waive', '--workspace', gov, '--project', project, '--session', SESSION]) },
    { name: '--lang fr', reason: 'lang_invalid', build: () => cli(waiveArgs(['--lang', 'fr'])) },
    { name: '--host vim', reason: 'host_invalid', build: () => cli(waiveArgs(['--host', 'vim'])) },
    { name: 'placeholder session id', reason: 'session_id_invalid', build: () => cli(['waive', '--workspace', gov, '--project', project, '--session', 'openclaw:session-unavailable', '--rule', 'rule-a', '--reason', REASON]) },
    { name: 'unknown session', reason: 'session_not_found', build: () => cli(['waive', '--workspace', gov, '--project', project, '--session', 'ghost', '--rule', 'rule-a', '--reason', REASON]) },
    {
      name: 'trajectory names two hosts',
      reason: 'host_ambiguous',
      build: () => {
        seedMixedSession('mixed');
        return cli(['waive', '--workspace', gov, '--project', project, '--session', 'mixed', '--rule', 'rule-a', '--reason', REASON]);
      },
    },
    { name: 'no active policy for the rule (phase 2 default)', reason: 'waiver_not_allowed', build: () => cli(waiveArgs()) },
    { name: 'rule unknown to the policy', reason: 'waiver_not_allowed', build: () => waiveViaHandler(quotaOne, { rule: 'rule-zzz' }) },
    {
      name: 'active policy cannot be read',
      reason: 'rule_policy_unavailable',
      build: () => waiveViaHandler({ loadRequiredCustomCheckIds: () => undefined, loadWaiverPolicy: () => { throw new Error('policy store unreadable'); } }),
    },
    { name: 'malformed rule id', reason: 'waiver_rule_id_invalid', build: () => waiveViaHandler({ loadRequiredCustomCheckIds: () => undefined, loadWaiverPolicy: () => ({ quota: 1, obligationLabel: { 'zh-CN': 'x', en: 'x' } }) }, { rule: 'bad rule!' }) },
    { name: 'reason too short', reason: 'waiver_reason_invalid', build: () => waiveViaHandler(quotaOne, { reason: 'too short' }) },
    { name: '--reason and --reason-file together', reason: 'waiver_reason_source_conflict', build: () => cli(waiveArgs(['--reason-file', '.principles/modes/waive-rule-a.txt'])) },
    { name: 'reason file outside .principles/modes', reason: 'waiver_reason_file_outside_modes_dir', build: () => cli(['waive', '--workspace', gov, '--project', project, '--session', SESSION, '--rule', 'rule-a', '--reason-file', '.principles/reason.txt']) },
    { name: 'reason file missing', reason: 'waiver_reason_file_unreadable', build: () => cli(['waive', '--workspace', gov, '--project', project, '--session', SESSION, '--rule', 'rule-a', '--reason-file', '.principles/modes/missing.txt']) },
    {
      name: 'reason file over the size bound',
      reason: 'waiver_reason_file_too_large',
      build: () => cli(['waive', '--workspace', gov, '--project', project, '--session', SESSION, '--rule', 'rule-a', '--reason-file', writeDeclaration('big-reason.txt', 'x'.repeat(MODE_DECLARATION_MAX_BYTES + 1))]),
    },
    {
      name: 'quota used up',
      reason: 'waiver_quota_exhausted',
      build: async () => {
        expect(strictJson(await waiveViaHandler(quotaOne)(true)).status).toBe('waived');
        return waiveViaHandler(quotaOne);
      },
    },
  ];

  it.each(waiveCases)('$reason: $name', async ({ reason, build }) => {
    await expectRefusalBothModes(reason, await build());
  });

  it('passes a store failure through, with the store nextAction and reason mapping', async () => {
    failingWaive(new ModeDeclarationStoreError('store_busy', 'busy', 'retry the same command'));
    const busy = await expectRefusalBothModes('store_busy', waiveViaHandler(quotaOne), 1);
    expect(busy.nextAction).toBe('retry the same command');
    failingWaive(new ModeDeclarationStoreError('waiver_invalid', 'bad waiver', 'fix it').withIssues([{ path: 'reason', message: 'too short' }]));
    await expectRefusalBothModes('waiver_reason_invalid', waiveViaHandler(quotaOne), 1);
    failingWaive(new ModeDeclarationStoreError('waiver_invalid', 'bad waiver', 'fix it').withIssues([{ path: 'ruleId', message: 'bad' }]));
    await expectRefusalBothModes('waiver_rule_id_invalid', waiveViaHandler(quotaOne), 1);
    failingWaive(new Error('disk full'));
    await expectRefusalBothModes('store_write_failed', waiveViaHandler(quotaOne), 1);
  });

  it('stops at the first failing check: the policy is read only after the session and host are settled, and nothing is written on a refusal', async () => {
    const policy = vi.fn<ModePolicySeam['loadWaiverPolicy']>(() => null);
    const seam: ModePolicySeam = { loadRequiredCustomCheckIds: () => undefined, loadWaiverPolicy: policy };
    const writes = writeSpies();
    seedMixedSession('mixed');
    const before: Partial<Parameters<typeof handleModeWaive>[0]>[] = [
      { rule: undefined },
      { lang: 'fr' },
      { host: 'vim' },
      { session: 'unknown' },
      { session: 'ghost' },
      { session: 'mixed' },
    ];
    for (const extra of before) {
      expect(strictJson(await waiveViaHandler(seam, extra)(true)).status).toBe('refused');
      expect(policy).not.toHaveBeenCalled();
    }
    expect(strictJson(await waiveViaHandler(seam)(true))).toMatchObject({ reason: 'waiver_not_allowed' });
    expect(policy).toHaveBeenCalledTimes(1);
    expect(strictJson(await waiveViaHandler(waiverSeam(1), { reason: 'short' })(true))).toMatchObject({ reason: 'waiver_reason_invalid' });
    expect(writes.waive).not.toHaveBeenCalled();
    expect(rowCount()).toBe(0);
  });

  it('prints one strict JSON object on success and exits 0', async () => {
    const result = await waiveViaHandler(waiverSeam(2))(true);
    expect(strictJson(result)).toMatchObject({ status: 'waived', ruleId: 'rule-a', remaining: 1 });
    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toEqual([]);
  });

  it('records a waiver reason with a secret only in redacted form', async () => {
    const reason = `The rule does not apply because token ${SECRET} was only used in a log line.`;
    expect(strictJson(await waiveViaHandler(waiverSeam(1), { reason })(true)).status).toBe('waived');
    const shown = await run(['show', '--workspace', gov, '--session', SESSION, '--json']);
    expect(shown.stdout.join('\n')).not.toContain(SECRET);
    expect(shown.stdout.join('\n')).toContain('REDACTED');
  });
});

describe('pd mode waive — the reason in a file (--reason-file)', () => {
  const quotaOne = waiverSeam(1);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  /**
   * `[label, text, local path the store must redact, if any]`: reasons an agent really writes, up to text
   * every shell would act on. The store's evidence sanitizer treats the text exactly as it treats an
   * inline reason: a local path is redacted, every other character is kept.
   */
  const REASONS: readonly (readonly [string, string, string?])[] = [
    ['a long Chinese sentence with commas, a period and enumeration commas', '这次改动只更新了 README 和 docs 目录下的说明文档，没有触碰任何源码、测试或构建脚本，因此这条规则不适用于本次操作。'],
    ['a Chinese sentence quoting the rule with curly double quotes', '这次改动只更新了说明文档，没有触碰任何源码、测试或构建脚本，因此“提交前先验证”这条规则不适用于本次操作。'],
    ['an English sentence with apostrophes, a colon and parentheses', "It isn't a behavior change: only the rule's docs (README and docs/) changed, so this rule doesn't apply here."],
    ['a reason naming files by absolute path', 'Only D:\\docs\\guide.md and its mirror at /srv/docs/guide.md changed, nothing under src.', 'D:\\docs\\guide.md'],
    ['a reason naming a file under a path with spaces', 'Only the file at D:\\My Projects\\app\\docs\\guide.md changed, so the verify step is not needed here.', 'My Projects'],
    ['text every shell would read', 'He said "ok" (twice): $HOME is set, %COMSPEC% too, a & b | c > d, then `whoami` and !PATH!'],
  ];
  const reasonFileArgs = (file: string): string[] => ['waive', '--workspace', gov, '--project', project, '--session', SESSION, '--rule', 'rule-a', '--reason-file', file];
  const fromFile = (file: string): Invoke => waiveViaHandler(quotaOne, { reason: undefined, reasonFile: file });
  const storedReason = async (): Promise<string> => {
    const shown = parseOnly(await run(['show', '--workspace', gov, '--session', SESSION, '--json']));
    const sessions = shown.sessions as { records: Record<string, unknown>[] }[];
    return String(sessions[0]?.records[0]?.reason);
  };

  it.each(REASONS)('records the waiver from the file: %s', async (_label, reason, localPath) => {
    expect(parseOnly(await fromFile(writeDeclaration('waive-rule-a.txt', reason))(true))).toMatchObject({ status: 'waived', ruleId: 'rule-a', revision: 1 });
    const stored = await storedReason();
    if (localPath === undefined) {
      expect(stored).toBe(reason);
    } else {
      expect(stored).not.toContain(localPath);
      expect(stored).toContain('<path:');
    }
    expect(rowCount()).toBe(1);
  });

  it('a secret read from the file never reaches the store as it was written: the evidence sanitizer redacts it', async () => {
    expect(parseOnly(await fromFile(writeDeclaration('secret.txt', `the key ${SECRET} was pasted into this reason by mistake`))(true))).toMatchObject({ status: 'waived' });
    const stored = await storedReason();
    expect(stored).not.toContain(SECRET);
    expect(stored).toContain('was pasted into this reason by mistake');
  });

  it('a secret shape the sanitizer cannot redact makes the store refuse the waiver, and nothing is kept', async () => {
    const bearer = `Authorization: Bearer ${'Q'.repeat(40)}`;
    const out = await expectRefusalBothModes('sanitization_invalid', fromFile(writeDeclaration('token.txt', `the request carried ${bearer} and nothing else of note`)), 1);
    expect(JSON.stringify(out)).not.toContain(bearer);
  });

  it('reads the file as UTF-8 text and keeps the reason on one line: a byte-order mark goes, line breaks and runs of blanks become one space, the ends are trimmed', async () => {
    const file = writeDeclaration('waive-rule-a.txt', '\uFEFF  First line of a reason that is long enough.\r\n\tSecond line   with   runs of blanks.  \n');
    expect(parseOnly(await fromFile(file)(true))).toMatchObject({ status: 'waived' });
    expect(await storedReason()).toBe('First line of a reason that is long enough. Second line with runs of blanks.');
  });

  it('parses --reason-file on the real Commander tree and reads the file before anything else is judged', async () => {
    const file = writeDeclaration('waive-rule-a.txt', REASONS[2]?.[1] ?? REASON);
    // No policy is active in the default seam: the file was accepted, the rule is what refuses.
    expect(strictJson(await run([...reasonFileArgs(file), '--host', 'codex', '--json']))).toMatchObject({ status: 'refused', reason: 'waiver_not_allowed' });
  });

  it('refuses a reason file outside .principles/modes and writes nothing', async () => {
    const out = await expectRefusalBothModes('waiver_reason_file_outside_modes_dir', cli(reasonFileArgs(writeDeclaration('reason.txt', REASON, '.principles'))));
    expect(String(out.nextAction)).toContain('.principles/modes/');
    await expectRefusalBothModes('waiver_reason_file_outside_modes_dir', cli(reasonFileArgs(path.join(outside, 'reason.txt'))));
    await expectRefusalBothModes('waiver_reason_file_outside_modes_dir', cli(reasonFileArgs(path.join('.principles', 'modes', '..', 'reason.txt'))));
  });

  it('refuses a file of the modes directory that is not a .txt file', async () => {
    await expectRefusalBothModes('waiver_reason_file_outside_modes_dir', cli(reasonFileArgs(writeDeclaration('reason.json', REASON))));
    await expectRefusalBothModes('waiver_reason_file_outside_modes_dir', cli(reasonFileArgs(writeDeclaration('reason', REASON))));
  });

  it('refuses when the modes directory itself is a link to a directory outside the project', async () => {
    fs.mkdirSync(path.join(outside, 'modes'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'modes', 'reason.txt'), REASON);
    fs.mkdirSync(path.join(project, '.principles'));
    fs.symlinkSync(path.join(outside, 'modes'), path.join(project, '.principles', 'modes'), linkType);
    await expectRefusalBothModes('waiver_reason_file_outside_modes_dir', cli(reasonFileArgs('.principles/modes/reason.txt')));
  });

  it('refuses a missing reason file and says where to write it', async () => {
    const out = await expectRefusalBothModes('waiver_reason_file_unreadable', cli(reasonFileArgs('.principles/modes/waive-missing.txt')));
    expect(String(out.nextAction)).toContain('.principles/modes/waive-missing.txt');
    expect(String(out.nextAction)).toContain('20 to 1000 characters');
  });

  it('refuses a directory named like a reason file', async () => {
    fs.mkdirSync(path.join(project, '.principles', 'modes', 'dir.txt'), { recursive: true });
    await expectRefusalBothModes('waiver_reason_file_unreadable', cli(reasonFileArgs('.principles/modes/dir.txt')));
  });

  it('refuses a reason file over the size bound from its size alone', async () => {
    const huge = writeDeclaration('huge.txt', REASON);
    fs.truncateSync(path.join(project, huge), MODE_DECLARATION_MAX_BYTES + 1);
    const out = await expectRefusalBothModes('waiver_reason_file_too_large', cli(reasonFileArgs(huge)));
    expect(String(out.detail)).toContain(String(MODE_DECLARATION_MAX_BYTES));
  });

  it("the file's text is still judged as a reason: too short or too long is refused, after the quota as before", async () => {
    await expectRefusalBothModes('waiver_reason_invalid', fromFile(writeDeclaration('short.txt', 'too short')));
    await expectRefusalBothModes('waiver_reason_invalid', fromFile(writeDeclaration('long.txt', 'x'.repeat(1001))));
  });

  it('refuses --reason and --reason-file together, and neither', async () => {
    const both = await expectRefusalBothModes('waiver_reason_source_conflict', cli(waiveArgs(['--reason-file', writeDeclaration('waive-rule-a.txt', REASON)])));
    expect(String(both.nextAction)).toContain('not both');
    const neither = await expectRefusalBothModes('missing_argument', cli(['waive', '--workspace', gov, '--project', project, '--session', SESSION, '--rule', 'rule-a']));
    expect(String(neither.detail)).toContain('--reason | --reason-file');
  });
});

describe('pd mode show — failures and success output (8.2)', () => {
  it('refuses with a structured reason in both modes and never writes', async () => {
    await expectRefusalBothModes('missing_argument', cli(['show']));
    await expectRefusalBothModes('session_id_invalid', cli(['show', '--workspace', gov, '--session', 'unknown']));
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-bare-'));
    try {
      await expectRefusalBothModes('store_unavailable', cli(['show', '--workspace', bare]));
      expect(fs.existsSync(resolveStateDbPath(bare))).toBe(false);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  it('turns a failing read into store_read_failed and passes store errors through', async () => {
    vi.spyOn(SqliteModeDeclarationStore.prototype, 'listRecentSessions').mockImplementation(() => { throw new Error('read exploded'); });
    await expectRefusalBothModes('store_read_failed', cli(['show', '--workspace', gov]));
    vi.spyOn(SqliteModeDeclarationStore.prototype, 'listRecentSessions').mockImplementation(() => {
      throw new ModeDeclarationStoreError('record_corrupt', 'row 3 is corrupt', 'treat as unavailable');
    });
    const out = await expectRefusalBothModes('record_corrupt', cli(['show', '--workspace', gov]));
    expect(out.nextAction).toBe('treat as unavailable');
  });

  it('prints one strict JSON object per success and no stderr, in --json and text mode', async () => {
    await run(declareArgs(writeDeclaration('plan.json', scopeDeclaration()), ['--json']));
    const writes = writeSpies();
    for (const args of [['show', '--workspace', gov], ['show', '--workspace', gov, '--session', SESSION]]) {
      const asJson = await run([...args, '--json']);
      expect(strictJson(asJson).status).toBe('ok');
      expect(asJson.exitCode).toBeUndefined();
      expect(asJson.stderr).toEqual([]);
      const asText = await run(args);
      expect(asText.stdout.join('\n').length).toBeGreaterThan(0);
      expect(asText.stderr).toEqual([]);
      expect(asText.exitCode).toBeUndefined();
    }
    expect(writes.declare).not.toHaveBeenCalled();
    expect(writes.waive).not.toHaveBeenCalled();
    expect(rowCount()).toBe(1);
  });
});

describe('pd mode — real argument parsing (8.2)', () => {
  it('rejects unknown options, unknown subcommands and flags without a value before any handler runs', async () => {
    const writes = writeSpies();
    const file = writeDeclaration('plan.json', scopeDeclaration());
    await expect(run([...declareArgs(file), '--frobnicate'])).rejects.toThrow(/unknown option/);
    await expect(run([...waiveArgs(), '--frobnicate'])).rejects.toThrow(/unknown option/);
    await expect(run(['show', '--workspace', gov, '--frobnicate'])).rejects.toThrow(/unknown option/);
    await expect(run(['declare', '--workspace', gov, '--project', project, '--session', SESSION, '--file'])).rejects.toThrow(/argument missing/);
    await expect(run(['frob'])).rejects.toThrow(/unknown command/);
    expect(stdout).toEqual([]);
    expect(writes.declare).not.toHaveBeenCalled();
    expect(writes.waive).not.toHaveBeenCalled();
    expect(rowCount()).toBe(0);
  });

  it('a missing required value reaches the handler as a structured missing_argument, not a Commander error', async () => {
    const out = strictJson(await run(['declare', '--json']));
    expect(out).toMatchObject({ status: 'refused', reason: 'missing_argument' });
    for (const flag of ['--workspace', '--project', '--session', '--file']) expect(String(out.detail)).toContain(flag);
  });

  it('validates --lang and --host through the real parser', async () => {
    expect(strictJson(await run(waiveArgs(['--lang', 'fr', '--json'])))).toMatchObject({ reason: 'lang_invalid' });
    expect(strictJson(await run(waiveArgs(['--lang', 'zh-cn', '--json'])))).toMatchObject({ reason: 'lang_invalid' });
    expect(strictJson(await run(waiveArgs(['--host', 'VIM', '--json'])))).toMatchObject({ reason: 'host_invalid' });
    expect(strictJson(await run(declareArgs(writeDeclaration('plan.json', scopeDeclaration()), ['--host', 'OpenClaw', '--json'])))).toMatchObject({ reason: 'host_invalid' });
    expect(rowCount()).toBe(0);
  });

  it('gives the same result for any argument order, --opt=value, and the -w short flag', async () => {
    const file = writeDeclaration('plan.json', scopeDeclaration());
    const shuffled = ['--json', '--file', file, '--session', SESSION, '--project', project, '-w', gov];
    expect(strictJson(await run(['declare', ...shuffled]))).toMatchObject({ status: 'declared', revision: 1 });
    const equals = ['declare', `--workspace=${gov}`, `--project=${project}`, `--session=${SESSION}`, `--file=${file}`, '--json'];
    expect(strictJson(await run(equals))).toMatchObject({ status: 'declared', revision: 2 });
    expect(strictJson(await run(['show', '--json', '--session', SESSION, '--workspace', gov])).sessions).toHaveLength(1);
    // Reordered refusals still refuse the same way.
    const bad = writeDeclaration('bad.json', '{ nope');
    expect(strictJson(await run(['declare', '--json', '--file', bad, '--session', SESSION, '--project', project, '--workspace', gov]))).toMatchObject({ reason: 'declaration_json_invalid' });
    expect(rowCount()).toBe(2);
  });

  it('takes --json as a flag only: it never swallows the next argument', async () => {
    const out = strictJson(await run(['show', '--json', '--workspace', gov]));
    expect(out).toEqual({ status: 'ok', sessions: [] });
  });
});

describe('pd mode declare — declaration file safety (8.2)', () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  it('refuses when .principles/modes itself is a link to a directory outside the project', async () => {
    fs.mkdirSync(path.join(outside, 'modes'));
    fs.writeFileSync(path.join(outside, 'modes', 'decl.json'), JSON.stringify(scopeDeclaration()));
    fs.mkdirSync(path.join(project, '.principles'));
    fs.symlinkSync(path.join(outside, 'modes'), path.join(project, '.principles', 'modes'), linkType);
    await expectRefusalBothModes('declaration_file_outside_modes_dir', cli(declareArgs('.principles/modes/decl.json')));
  });

  it('refuses when .principles is a link to a directory outside the project', async () => {
    fs.mkdirSync(path.join(outside, 'modes'));
    fs.writeFileSync(path.join(outside, 'modes', 'decl.json'), JSON.stringify(scopeDeclaration()));
    fs.symlinkSync(outside, path.join(project, '.principles'), linkType);
    await expectRefusalBothModes('declaration_file_outside_modes_dir', cli(declareArgs('.principles/modes/decl.json')));
  });

  it('refuses a path that leaves the project and enters another .principles/modes, but accepts one that returns to the real modes dir', async () => {
    fs.mkdirSync(path.join(outside, '.principles', 'modes'), { recursive: true });
    fs.writeFileSync(path.join(outside, '.principles', 'modes', 'plan.json'), JSON.stringify(scopeDeclaration()));
    const viaOutside = path.join('..', path.basename(outside), '.principles', 'modes', 'plan.json');
    await expectRefusalBothModes('declaration_file_outside_modes_dir', cli(declareArgs(viaOutside)));
    // Out and back: the real file is the one inside the project, so the containment check passes.
    const real = writeDeclaration('plan.json', scopeDeclaration());
    const outAndBack = path.join('..', path.basename(outside), '..', path.basename(project), real);
    expect(strictJson(await run(declareArgs(outAndBack, ['--json'])))).toMatchObject({ status: 'declared', revision: 1 });
    const insideDots = path.join('.principles', 'modes', 'sub', '..', 'plan.json');
    expect(strictJson(await run(declareArgs(insideDots, ['--json'])))).toMatchObject({ status: 'declared', revision: 2 });
  });

  it('refuses a directory named like a declaration file', async () => {
    fs.mkdirSync(path.join(project, '.principles', 'modes', 'dir.json'), { recursive: true });
    await expectRefusalBothModes('declaration_file_unreadable', cli(declareArgs('.principles/modes/dir.json')));
  });

  it.runIf(process.platform === 'win32')('win32: path case does not matter for the directory, but the file is still contained', async () => {
    const real = writeDeclaration('plan.json', scopeDeclaration());
    expect(real).toBe('.principles/modes/plan.json');
    const shouted = path.join('.PRINCIPLES', 'MODES', 'plan.json');
    expect(strictJson(await run(declareArgs(shouted, ['--json'])))).toMatchObject({ status: 'declared', revision: 1 });
    const upperProject = project.toUpperCase();
    const out = strictJson(await run(['declare', '--workspace', gov, '--project', upperProject, '--session', SESSION, '--file', path.join(upperProject, '.principles', 'modes', 'plan.json'), '--json']));
    expect(out.status).toBe('declared');
    // The outside file is still refused when only its case is changed.
    fs.writeFileSync(path.join(outside, 'x.json'), JSON.stringify(scopeDeclaration()));
    expect(strictJson(await run(declareArgs(path.join(outside, 'X.JSON'), ['--json'])))).toMatchObject({ reason: 'declaration_file_outside_modes_dir' });
  });

  it.runIf(process.platform !== 'win32')('posix: .Principles/modes is a different directory and is refused', async () => {
    await expectRefusalBothModes('declaration_file_outside_modes_dir', cli(declareArgs(writeDeclaration('plan.json', scopeDeclaration(), '.Principles/modes'))));
  });

  it('accepts a declaration of exactly the size limit and refuses one byte more', async () => {
    const padTo = (bytes: number): string => {
      const body = JSON.stringify(scopeDeclaration());
      return body + ' '.repeat(bytes - Buffer.byteLength(body));
    };
    expect(strictJson(await run(declareArgs(writeDeclaration('exact.json', padTo(MODE_DECLARATION_MAX_BYTES)), ['--json'])))).toMatchObject({ status: 'declared' });
    const before = rowCount();
    const out = strictJson(await run(declareArgs(writeDeclaration('over.json', padTo(MODE_DECLARATION_MAX_BYTES + 1)), ['--json'])));
    expect(out).toMatchObject({ status: 'refused', reason: 'declaration_too_large' });
    expect(rowCount()).toBe(before);
  });

  it('refuses a 64 MB file from its size alone, without reading it', async () => {
    const huge = writeDeclaration('huge.json', '{}');
    fs.truncateSync(path.join(project, huge), 64 * 1024 * 1024);
    const allocations: number[] = [];
    const realAllocUnsafe = Buffer.allocUnsafe.bind(Buffer);
    vi.spyOn(Buffer, 'allocUnsafe').mockImplementation((size: number) => { allocations.push(size); return realAllocUnsafe(size); });
    const started = Date.now();
    const asJson = await run(declareArgs(huge, ['--json']));
    const elapsedMs = Date.now() - started;
    const out = strictJson(asJson);
    expect(out).toMatchObject({ status: 'refused', reason: 'declaration_too_large' });
    expect(String(out.detail)).toContain(String(64 * 1024 * 1024));
    // No read buffer was allocated at all: the fstat pre-check refused before any read.
    expect(allocations.filter((size) => size > MODE_DECLARATION_MAX_BYTES)).toEqual([]);
    expect(elapsedMs).toBeLessThan(5000);
    expect(rowCount()).toBe(0);
  });

  it('accepts a UTF-8 BOM and refuses a file that is not JSON text', async () => {
    const withBom = writeDeclaration('bom.json', `\uFEFF${JSON.stringify(scopeDeclaration())}`);
    expect(strictJson(await run(declareArgs(withBom, ['--json']))).status).toBe('declared');
    await expectRefusalBothModes('declaration_json_invalid', cli(declareArgs(writeDeclaration('binary.json', '\u0000\u0001\u0002'))));
  });

  it('refuses a declaration with a secret in its declared scope and stores nothing', async () => {
    const out = await expectRefusalBothModes('sanitization_invalid', cli(declareArgs(writeDeclaration('secret-scope.json', { ...scopeDeclaration(), acts: { scope: { inScope: [`src/${SECRET}.ts`], outOfScope: ['rest'] } } }))), 1);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
});

describe('pd mode declare — V2 decisionBasis and principle cross-check (SPEC v0.4 §4.1, §8.1.2)', () => {
  const ACTIVE_UUID = '11111111-1111-4111-8111-111111111111';
  const CANDIDATE_UUID = '22222222-2222-4222-8222-222222222222';
  const CANDIDATE_WITH_ACTIVATION_UUID = '33333333-3333-4333-8333-333333333333';
  const ARCHIVED_UUID = '44444444-4444-4444-8444-444444444444';
  const UNKNOWN_UUID = '99999999-9999-4999-8999-999999999999';
  const LEGACY_TITLE = 'Always verify before edit';

  it('populates crossCheck.principles for diagnose mode (no investigate/verify) across active, inactive, legacy_title and unknown_id', async () => {
    const stateDir = path.join(gov, '.state');
    addPrincipleToLedger(stateDir, makeLedgerPrinciple(ACTIVE_UUID, 'active'));
    addPrincipleToLedger(stateDir, makeLedgerPrinciple(CANDIDATE_UUID, 'candidate'));
    addPrincipleToLedger(stateDir, makeLedgerPrinciple(CANDIDATE_WITH_ACTIVATION_UUID, 'candidate'));
    addPrincipleToLedger(stateDir, makeLedgerPrinciple(ARCHIVED_UUID, 'archived'));

    await seedPromptActivation({
      activationId: 'act-uuid-1',
      artifactId: 'art-uuid-1',
      targetRef: `ledger://${CANDIDATE_WITH_ACTIVATION_UUID}`,
      sourcePrincipleId: CANDIDATE_WITH_ACTIVATION_UUID,
      contentJson: { principleId: CANDIDATE_WITH_ACTIVATION_UUID, text: 'Active via prompt activation.' },
    });
    await seedPromptActivation({
      activationId: 'act-legacy-1',
      artifactId: 'art-legacy-1',
      targetRef: `ledger://${LEGACY_TITLE}`,
      sourcePrincipleId: LEGACY_TITLE,
      contentJson: { principleId: LEGACY_TITLE, text: 'Legacy title principle.' },
    });

    const diagnoseDecl = {
      version: 2,
      situation: { class: 'substantial', reason: 'diagnose a flaky test' },
      mode: 'diagnose',
      acts: {
        diagnose: {
          symptom: 'test fails intermittently with EEXIST',
          reproduction: 'run vitest twice in parallel',
          hypotheses: [{ cause: 'shared temp state', check: 'inspect temp path prefix', result: 'collision confirmed' }],
          nextStep: 'isolate temp directory per test',
        },
      },
      decisionBasis: {
        principles: [
          { principleId: ACTIVE_UUID.toUpperCase() },
          { principleId: CANDIDATE_WITH_ACTIVATION_UUID },
          { principleId: LEGACY_TITLE },
          { principleId: CANDIDATE_UUID },
          { principleId: ARCHIVED_UUID },
          { principleId: UNKNOWN_UUID },
        ],
        rationale: 'Inspecting root cause before touching production code.',
        readOnly: true,
      },
    };

    const result = await run(declareArgs(writeDeclaration('diagnose.json', diagnoseDecl), ['--json']));
    const out = strictJson(result);
    expect(result.exitCode).toBeUndefined();
    expect(result.stderr).toEqual([]);
    expect(out).toMatchObject({
      status: 'declared',
      acts: ['diagnose'],
      crossCheck: {
        acts: {},
        principles: {
          status: 'checked',
          entries: [
            { principleId: ACTIVE_UUID, status: 'active_in_workspace' },
            { principleId: CANDIDATE_WITH_ACTIVATION_UUID, status: 'active_in_workspace' },
            { principleId: LEGACY_TITLE, status: 'active_in_workspace' },
            { principleId: CANDIDATE_UUID, status: 'inactive_in_workspace' },
            { principleId: ARCHIVED_UUID, status: 'inactive_in_workspace' },
            { principleId: UNKNOWN_UUID, status: 'unknown_id' },
          ],
        },
      },
    });
  });

  it('populates crossCheck.principles for consult mode (no investigate/verify) with overridden conflictResolution', async () => {
    const stateDir = path.join(gov, '.state');
    addPrincipleToLedger(stateDir, makeLedgerPrinciple(ACTIVE_UUID, 'active'));
    const consultDecl = {
      version: 2,
      situation: { class: 'high_stakes', reason: 'needs owner sign-off' },
      mode: 'consult',
      acts: {
        escalate: {
          question: 'Proceed with schema drop?',
          options: ['Drop now', 'Defer to next release'],
          recommendation: 'Defer to next release',
          ifUndecided: 'Keep existing schema intact',
        },
      },
      decisionBasis: {
        principles: [{ principleId: ACTIVE_UUID, overridden: true }],
        rationale: 'Escalating to Owner before any destructive action.',
        conflictResolution: 'Owner requested review before yielding active caution principle.',
      },
    };

    const result = await run(declareArgs(writeDeclaration('consult.json', consultDecl), ['--json']));
    const out = strictJson(result);
    expect(out).toMatchObject({
      status: 'declared',
      acts: ['escalate'],
      crossCheck: {
        acts: {},
        principles: {
          status: 'checked',
          entries: [{ principleId: ACTIVE_UUID, status: 'active_in_workspace' }],
        },
      },
    });
  });

  it('degrades crossCheck.principles to unavailable when the principle ledger schema is unreadable, without blocking declaration', async () => {
    const db = new Database(resolveStateDbPath(gov));
    try {
      // Drop one additive ledger table so readSqlitePrincipleLedgerState sees an incomplete schema (availability.status = 'unreadable').
      db.exec('DROP TABLE rule_candidate_bindings');
    } finally {
      db.close();
    }

    const decl = scopeDeclaration({}, {
      principles: [{ principleId: ACTIVE_UUID }],
      rationale: 'Declaring even though principle ledger is unreadable.',
    });
    const file = writeDeclaration('unreadable-ledger.json', decl);
    const asJson = await run(declareArgs(file, ['--json']));
    const out = strictJson(asJson);
    expect(asJson.exitCode).toBeUndefined();
    expect(out).toMatchObject({
      status: 'declared',
      crossCheck: {
        acts: {},
        principles: { status: 'unavailable', entries: [] },
      },
    });
    // The degradation is observable (rc-9): stdout is still exactly one JSON object,
    // and the reason for `unavailable` is reported on stderr instead of vanishing.
    expect(asJson.stderr.join('\n')).toContain('pd mode declare: principle cross-check unavailable (');

    const asText = await run(declareArgs(file));
    expect(asText.exitCode).toBeUndefined();
    expect(asText.stdout.join('\n')).toContain('Principle cross-check: unavailable');
  });

  it('degrades crossCheck.principles to unavailable when prompt activation lookup throws, without blocking declaration', async () => {
    vi.spyOn(SqliteActivationStateStore.prototype, 'listPromptActivations').mockRejectedValueOnce(new Error('activations corrupt'));
    const decl = scopeDeclaration({}, {
      principles: [{ principleId: ACTIVE_UUID }],
      rationale: 'Declaring when activation store query throws an error.',
    });
    const result = await run(declareArgs(writeDeclaration('activation-fail.json', decl), ['--json']));
    const out = strictJson(result);
    expect(result.exitCode).toBeUndefined();
    expect(out).toMatchObject({
      status: 'declared',
      crossCheck: {
        acts: {},
        principles: { status: 'unavailable', entries: [] },
      },
    });
    expect(result.stderr.join('\n')).toContain('principle cross-check unavailable (activations corrupt)');
  });

  it('rejects missing decisionBasis, short rationale, and V1 version via the real Commander parser without mutating state.db', async () => {
    const missingBasis = {
      version: 2,
      situation: { class: 'substantial', reason: 'multi-file change' },
      mode: 'plan',
      acts: { scope: { inScope: ['src/a.ts'], outOfScope: ['rest'] } },
    };
    const r1 = await expectRefusalBothModes('declaration_schema_invalid', cli(declareArgs(writeDeclaration('missing-basis.json', missingBasis))));
    expect(JSON.stringify(r1.errors)).toContain('decisionBasis');

    const shortRationale = scopeDeclaration({}, { principles: [], rationale: 'too short' });
    const r2 = await expectRefusalBothModes('declaration_schema_invalid', cli(declareArgs(writeDeclaration('short-rationale.json', shortRationale))));
    expect(JSON.stringify(r2.errors)).toContain('decisionBasis.rationale');

    const legacyV1 = {
      version: 1,
      situation: { class: 'substantial', reason: 'multi-file change' },
      mode: 'plan',
      acts: { scope: { inScope: ['src/a.ts'], outOfScope: ['rest'] } },
    };
    const r3 = await expectRefusalBothModes('declaration_schema_invalid', cli(declareArgs(writeDeclaration('legacy-v1.json', legacyV1))));
    expect(JSON.stringify(r3.errors)).toContain('version');
    expect(rowCount()).toBe(0);
  });

  it('refuses an unredactable secret or redactable secret in decisionBasis.principles[].principleId without writing to mode_declarations', async () => {
    const bearer = `Authorization: Bearer ${'Q'.repeat(40)}`;
    const withBearer = scopeDeclaration({}, {
      principles: [{ principleId: bearer }],
      rationale: 'Testing unredactable secret refusal in principleId field.',
    });
    const outBearer = await expectRefusalBothModes('sanitization_invalid', cli(declareArgs(writeDeclaration('secret-bearer-id.json', withBearer))), 1);
    expect(JSON.stringify(outBearer)).not.toContain(bearer);

    const withRedactable = scopeDeclaration({}, {
      principles: [{ principleId: `ref-${SECRET}` }],
      rationale: 'Testing redactable secret refusal in principleId field.',
    });
    const outSecret = await expectRefusalBothModes('sanitization_invalid', cli(declareArgs(writeDeclaration('secret-id.json', withRedactable))), 1);
    expect(JSON.stringify(outSecret)).not.toContain(SECRET);
    expect(rowCount()).toBe(0);
  });

  it('does not echo a duplicate secret-like principleId in JSON or text refusal output', async () => {
    const secretLikeId = 'sk-proj-duplicateSecretValue9876543210';
    const dupDecl = scopeDeclaration({}, {
      principles: [{ principleId: secretLikeId }, { principleId: secretLikeId }],
      rationale: 'Testing duplicate secret-like principleId does not leak in errors.',
    });
    const file = writeDeclaration('dup-secret-id.json', dupDecl);
    const asJson = await run(declareArgs(file, ['--json']));
    const parsed = strictJson(asJson);
    expect(asJson.exitCode).toBe(1);
    expect(parsed).toMatchObject({ status: 'refused', reason: 'declaration_schema_invalid' });
    expect(JSON.stringify(parsed)).not.toContain(secretLikeId);

    const asText = await run(declareArgs(file));
    expect(asText.exitCode).toBe(1);
    expect(asText.stdout.join('\n')).not.toContain(secretLikeId);
    expect(asText.stderr.join('\n')).not.toContain(secretLikeId);
    expect(rowCount()).toBe(0);
  });

  it('keeps content_digest invariant when cross_check_json changes for the same V2 declaration', async () => {
    const decl = scopeDeclaration({}, {
      principles: [{ principleId: ACTIVE_UUID }],
      rationale: 'Same declaration declared before and after principle activation.',
    });
    const file = writeDeclaration('digest-invariant.json', decl);

    const first = strictJson(await run(declareArgs(file, ['--json'])));
    expect(first).toMatchObject({
      status: 'declared',
      crossCheck: { principles: { status: 'checked', entries: [{ principleId: ACTIVE_UUID, status: 'unknown_id' }] } },
    });

    addPrincipleToLedger(path.join(gov, '.state'), makeLedgerPrinciple(ACTIVE_UUID, 'active'));
    const second = strictJson(await run(declareArgs(file, ['--json'])));
    expect(second).toMatchObject({
      status: 'declared',
      crossCheck: { principles: { status: 'checked', entries: [{ principleId: ACTIVE_UUID, status: 'active_in_workspace' }] } },
    });

    expect(second.digest).toBe(first.digest);
    const db = new Database(resolveStateDbPath(gov), { readonly: true });
    try {
      const rows = db.prepare('SELECT content_digest, cross_check_json FROM mode_declarations ORDER BY revision ASC').all() as {
        content_digest: string;
        cross_check_json: string;
      }[];
      expect(rows).toHaveLength(2);
      expect(rows[0]?.content_digest).toBe(rows[1]?.content_digest);
      expect(rows[0]?.cross_check_json).not.toBe(rows[1]?.cross_check_json);
    } finally {
      db.close();
    }
  });
});
