import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, buildToolSemanticRegistry } from '@principles/core/runtime';
import {
  computeSessionWriteTargets,
  createWorkspaceSessionWriteRowReader,
  type ReadSessionWriteRows,
  type SessionWriteRow,
} from '../src/session-write-targets.js';

const built = buildToolSemanticRegistry([
  { rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
  { rawToolName: 'Write', canonicalKind: 'write' },
  { rawToolName: 'Bash', canonicalKind: 'execute' },
  { rawToolName: 'Read', canonicalKind: 'read' },
]);
if (!built.ok) throw new Error('test registry invalid');
const toolSemantics = built.registry;

const ROOT = '/proj';
let nextId = 1;
function row(toolName: string, params: Record<string, unknown>, outcome = 'success'): SessionWriteRow {
  return { id: nextId++, toolName, outcome, paramsJson: JSON.stringify(params) };
}
function patch(...files: string[]): Record<string, unknown> {
  return { command: `*** Begin Patch\n${files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`).join('\n')}\n*** End Patch` };
}
function compute(
  rows: readonly SessionWriteRow[],
  extra: { currentTargets?: string[]; exemptPrefixes?: string[]; platform?: string; projectRoot?: string } = {},
) {
  return computeSessionWriteTargets({
    readSessionWriteRows: () => rows,
    sessionId: 's1',
    beforeKey: 'k',
    currentTargets: extra.currentTargets ?? [],
    exemptPrefixes: extra.exemptPrefixes ?? ['.principles/modes/', 'memory/'],
    toolSemantics,
    projectRoot: extra.projectRoot ?? ROOT,
    platform: extra.platform ?? 'linux',
  });
}
const lowerBound = (result: ReturnType<typeof compute>): number => {
  if (result.status !== 'available') throw new Error(`unavailable: ${result.reason}`);
  return result.lowerBound;
};

describe('computeSessionWriteTargets (pure)', () => {
  it('counts the whole session, not a 100-row window', () => {
    const rows = Array.from({ length: 150 }, (_, i) => row('Write', { file_path: `src/f${i}.ts` }));
    const result = compute(rows);
    expect(result).toEqual({ status: 'available', lowerBound: 150, includesCurrent: true });
  });

  it('ignores execute/read rows even if a reader returns them, and counts unknown outcomes', () => {
    const rows = [
      row('Bash', { command: 'echo x > src/shell.ts' }),
      row('Read', { file_path: 'src/read.ts' }),
      row('Write', { file_path: 'src/unknown.ts' }, 'unknown'),
      row('Write', { file_path: 'src/failed.ts' }, 'failure'),
    ];
    expect(lowerBound(compute(rows))).toBe(2);
  });

  it('skips blocked rows', () => {
    const rows = [row('Write', { file_path: 'src/a.ts' }, 'blocked'), row('Write', { file_path: 'src/b.ts' })];
    expect(lowerBound(compute(rows))).toBe(1);
  });

  it('skips exempt history and current targets', () => {
    const rows = [
      row('Write', { file_path: '.principles/modes/p.json' }),
      row('Write', { file_path: 'memory/day.md' }),
      row('Write', { file_path: 'src/a.ts' }),
    ];
    const result = compute(rows, { currentTargets: ['/proj/memory/today.md', '/proj/src/b.ts'] });
    expect(lowerBound(result)).toBe(2);
  });

  it('exempts .principles/modes/ targets but not the same-prefix sibling .principles/modes-x/', () => {
    const rows = [
      row('Write', { file_path: '.principles/modes/x.json' }),
      row('Write', { file_path: '.principles/modes-x/a.json' }),
    ];
    const result = compute(rows);
    expect(lowerBound(result)).toBe(1);
  });
  it('counts every file of a multi-file patch', () => {
    const rows = [row('apply_patch', patch('src/a.ts', 'src/b.ts', 'docs/c.md'))];
    expect(lowerBound(compute(rows))).toBe(3);
  });

  it('drops <path:basename> targets without treating them as exemptions', () => {
    const rows = [
      row('apply_patch', patch('<path:a.ts>', 'src/real.ts')),
      row('Write', { file_path: '<path:b.ts>' }),
      row('Write', { path: '<tool:Write>' }),
    ];
    expect(lowerBound(compute(rows))).toBe(1);
  });

  it('drops truncated patch headers but keeps intact earlier headers', () => {
    const rows = [row('apply_patch', {
      command: '*** Begin Patch\n*** Update File: src/ok.ts\n@@\n+x\n*** Update File: src/cut___TRUNCATED___ts\n+y',
    })];
    expect(lowerBound(compute(rows))).toBe(1);
  });

  it('dedupes current targets against history keys across absolute/relative forms', () => {
    const rows = [row('Write', { file_path: 'src/a.ts' }), row('apply_patch', patch('./src/./b.ts'))];
    const result = compute(rows, { currentTargets: ['/proj/src/a.ts', 'src/b.ts', 'src/new.ts'] });
    expect(result).toEqual({ status: 'available', lowerBound: 3, includesCurrent: true });
  });

  it('does not count current targets it cannot prove inside the project', () => {
    const result = compute([], { currentTargets: ['/elsewhere/x.ts', '../outside.ts', '<tool:Write>', '', '/proj'] });
    expect(result).toEqual({ status: 'available', lowerBound: 0, includesCurrent: true });
  });

  it('compares win32 keys case-insensitively and accepts backslashes', () => {
    const rows = [row('Write', { file_path: 'src\\A.ts' }), row('Write', { file_path: 'Memory\\x.md' })];
    const result = compute(rows, { platform: 'win32', projectRoot: 'C:\\Proj', currentTargets: ['c:/proj/SRC/a.ts'] });
    expect(lowerBound(result)).toBe(1);
  });

  it('passes a write-kind predicate and the cutoff to the reader', () => {
    const seen: { sessionId: string; beforeKey: string | number; write: boolean[] }[] = [];
    const reader: ReadSessionWriteRows = (sessionId, beforeKey, isWriteTool) => {
      seen.push({ sessionId, beforeKey, write: ['apply_patch', 'Write', 'Bash', 'Read', 'Mystery'].map(isWriteTool) });
      return [];
    };
    computeSessionWriteTargets({
      readSessionWriteRows: reader, sessionId: 's9', beforeKey: 42, currentTargets: [], exemptPrefixes: [],
      toolSemantics, projectRoot: ROOT, platform: 'linux',
    });
    expect(seen).toEqual([{ sessionId: 's9', beforeKey: 42, write: [true, true, false, false, false] }]);
  });

  it('returns unavailable with a bounded reason when the reader throws', () => {
    const result = computeSessionWriteTargets({
      readSessionWriteRows: () => { throw new Error('x'.repeat(1000)); },
      sessionId: 's1', beforeKey: 'k', currentTargets: [], exemptPrefixes: [], toolSemantics, projectRoot: ROOT, platform: 'linux',
    });
    expect(result.status).toBe('unavailable');
    if (result.status === 'unavailable') {
      expect(result.reason.startsWith('session_write_targets_failed:')).toBe(true);
      expect(result.reason.length).toBeLessThanOrEqual(300);
    }
  });

  it('returns unavailable on malformed rows instead of skipping them', () => {
    const bad: SessionWriteRow = { id: 1, toolName: 'Write', outcome: 'success', paramsJson: '{not json' };
    expect(compute([bad]).status).toBe('unavailable');
    const notObject: SessionWriteRow = { id: 2, toolName: 'Write', outcome: 'success', paramsJson: '[1]' };
    const result = compute([notObject]);
    expect(result.status).toBe('unavailable');
  });
});

describe('createWorkspaceSessionWriteRowReader (real SQLite)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  interface Seed {
    session?: string;
    tool: string;
    params: Record<string, unknown>;
    outcome?: string;
    createdAt: string;
    projectDir?: string | null;
    hostKind?: string | null;
    toolUseId?: string | null;
  }

  function setup(project: string, seeds: Seed[]): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-swt-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, '.state'));
    const db = new Database(path.join(root, '.state', 'trajectory.db'));
    applyTrajectorySchemaBase(db);
    const insert = db.prepare(`INSERT INTO tool_calls
      (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const seed of seeds) {
      insert.run(
        seed.session ?? 's1', seed.tool, seed.outcome ?? 'success', JSON.stringify(seed.params), seed.createdAt,
        seed.projectDir === undefined ? project : seed.projectDir,
        seed.hostKind === undefined ? 'codex' : seed.hostKind,
        seed.toolUseId === undefined ? null : seed.toolUseId,
      );
    }
    db.close();
    return root;
  }

  const project = path.resolve(os.tmpdir(), 'pd-swt-project');
  const at = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  const cutoff = at(10_000);

  function run(workspace: string, opts: { hostKind?: string; exclude?: string; currentTargets?: string[]; beforeKey?: string } = {}) {
    return computeSessionWriteTargets({
      readSessionWriteRows: createWorkspaceSessionWriteRowReader(workspace, {
        projectDir: project, hostKind: opts.hostKind ?? 'codex', excludeToolUseId: opts.exclude ?? 'current',
      }),
      sessionId: 's1',
      beforeKey: opts.beforeKey ?? cutoff,
      currentTargets: opts.currentTargets ?? [],
      exemptPrefixes: ['memory/'],
      toolSemantics,
      projectRoot: project,
    });
  }

  it('counts all session writes beyond 100 rows, excluding execute rows', () => {
    const seeds: Seed[] = Array.from({ length: 130 }, (_, i) => ({ tool: 'Write', params: { file_path: `src/f${i}.ts` }, createdAt: at(i) }));
    seeds.push({ tool: 'Bash', params: { command: 'touch src/shell.ts' }, createdAt: at(200) });
    seeds.push({ tool: 'apply_patch', params: patch('src/p1.ts', 'memory/skip.md', '<path:x.ts>'), createdAt: at(201) });
    const workspace = setup(project, seeds);
    expect(run(workspace, { currentTargets: [path.join(project, 'src', 'f0.ts'), 'src/cur.ts'] }))
      .toEqual({ status: 'available', lowerBound: 132, includesCurrent: true });
  });

  it('filters by project_dir, host_kind, session, cutoff and current tool_use_id', () => {
    const workspace = setup(project, [
      { tool: 'Write', params: { file_path: 'src/in.ts' }, createdAt: at(1) },
      { tool: 'Write', params: { file_path: 'src/other-project.ts' }, createdAt: at(2), projectDir: path.resolve(os.tmpdir(), 'pd-swt-other') },
      { tool: 'Write', params: { file_path: 'src/null-project.ts' }, createdAt: at(3), projectDir: null },
      { tool: 'Write', params: { file_path: 'src/other-host.ts' }, createdAt: at(4), hostKind: 'workbuddy' },
      { tool: 'Write', params: { file_path: 'src/unstamped.ts' }, createdAt: at(5), hostKind: null },
      { tool: 'Write', params: { file_path: 'src/other-session.ts' }, createdAt: at(6), session: 's2' },
      { tool: 'Write', params: { file_path: 'src/future.ts' }, createdAt: at(20_000) },
      { tool: 'Write', params: { file_path: 'src/current.ts' }, createdAt: at(7), toolUseId: 'current' },
      { tool: 'Write', params: { file_path: 'src/blocked.ts' }, createdAt: at(8), outcome: 'blocked' },
      { tool: 'Write', params: { file_path: 'src/unknown.ts' }, createdAt: at(9), outcome: 'unknown' },
    ]);
    expect(run(workspace)).toEqual({ status: 'available', lowerBound: 2, includesCurrent: true });
    expect(run(workspace, { hostKind: 'workbuddy' })).toEqual({ status: 'available', lowerBound: 1, includesCurrent: true });
  });

  it('returns unavailable when the trajectory database is missing or the cutoff is not a string', () => {
    const missing = path.join(os.tmpdir(), 'pd-swt-does-not-exist');
    const result = run(missing);
    expect(result.status).toBe('unavailable');
    const workspace = setup(project, []);
    const badKey = computeSessionWriteTargets({
      readSessionWriteRows: createWorkspaceSessionWriteRowReader(workspace, { projectDir: project, hostKind: 'codex', excludeToolUseId: 'c' }),
      sessionId: 's1', beforeKey: 7, currentTargets: [], exemptPrefixes: [], toolSemantics, projectRoot: project,
    });
    expect(badKey.status).toBe('unavailable');
  });

  it('returns unavailable when a history row carries an out-of-domain outcome', () => {
    const result = computeSessionWriteTargets({
      readSessionWriteRows: () => [
        { id: 42, toolName: 'Write', outcome: 'bogus-outcome', paramsJson: JSON.stringify({ file_path: 'src/a.ts' }) },
      ],
      sessionId: 's1',
      beforeKey: 100,
      currentTargets: [],
      exemptPrefixes: [],
      toolSemantics,
      projectRoot: project,
    });
    expect(result.status).toBe('unavailable');
    if (result.status === 'unavailable') {
      expect(result.reason).toContain('session_write_row_invalid_outcome:42');
    }
  });

  it('deduplicates directory symlink/junction aliases to the same physical file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-swt-alias-'));
    try {
      const realDir = path.join(dir, 'src');
      fs.mkdirSync(realDir, { recursive: true });
      fs.writeFileSync(path.join(realDir, 'a.ts'), 'export const a = 1;\n');
      const linkDir = path.join(dir, 'linked');
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const result = computeSessionWriteTargets({
        readSessionWriteRows: () => [
          { id: 1, toolName: 'Write', outcome: 'success', paramsJson: JSON.stringify({ file_path: 'src/a.ts' }) },
        ],
        sessionId: 's1',
        beforeKey: 100,
        currentTargets: [path.join(linkDir, 'a.ts')],
        exemptPrefixes: [],
        toolSemantics,
        projectRoot: dir,
      });
      expect(result).toEqual({ status: 'available', lowerBound: 1, includesCurrent: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
