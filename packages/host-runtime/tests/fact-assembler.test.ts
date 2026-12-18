import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, buildToolSemanticRegistry } from '@principles/core/runtime';
import type { ModeStateFact, RuleHistoryWindow } from '@principles/core/runtime/internalization/rule-context-v2';
import type { FactId } from '@principles/core/runtime/internalization/rule-policy-facts';
import { EXPRESSION_LIMITS as KERNEL_EXPRESSION_LIMITS } from '../../principles-core/src/runtime/internalization/rule-policy/rule-expression.js';
import {
  MAX_ACTION_TARGETS,
  assembleFacts,
  createWorkspaceSessionActivityRowReader,
  type CurrentActionFacts,
  type FactQuery,
  type ReadSessionActivityRows,
  type SessionActivityRow,
} from '../src/fact-assembler.js';

const built = buildToolSemanticRegistry([
  { rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
  { rawToolName: 'Write', canonicalKind: 'write' },
  { rawToolName: 'Bash', canonicalKind: 'execute' },
  { rawToolName: 'Read', canonicalKind: 'read' },
]);
if (!built.ok) throw new Error('test registry invalid');
const toolSemantics = built.registry;

const PROJECT = path.resolve(os.tmpdir(), 'pd-fa-project');
const at = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

let nextId = 1;
function row(toolName: string, outcome: string, params: Record<string, unknown>, second: number): SessionActivityRow {
  return { id: nextId++, toolName, outcome, paramsJson: JSON.stringify(params), createdAt: at(second) };
}
const bash = (command: string, outcome: string, second: number): SessionActivityRow => row('Bash', outcome, { command }, second);

const ALL_FACTS: readonly FactId[] = [
  'action.kind', 'action.tool', 'action.targets', 'action.commandClasses', 'action.bashRisk', 'action.isSensitivePath',
  'session.writeTargets', 'session.hasWrites', 'session.lastWriteAt', 'session.toolFailureStreak',
  'session.toolFailureStreakStartAt', 'session.previousHighImpactAt', 'mode.latestSituationClass',
  'designGate.resolution', 'history',
];

function reader(rows: readonly SessionActivityRow[], truncated = false): ReadSessionActivityRows {
  return () => ({ rows, truncated });
}

function query(needed: readonly FactId[], overrides: Partial<FactQuery> = {}, current: Partial<CurrentActionFacts> = {}): FactQuery {
  return {
    needed: new Set(needed),
    current: { kind: 'execute', toolName: 'Bash', ...current },
    sessionWriteTargets: { status: 'available', lowerBound: 3, includesCurrent: true },
    readActivity: reader([]),
    history: undefined,
    modeState: undefined,
    designGate: undefined,
    toolSemantics,
    sessionId: 's1',
    beforeKey: at(10_000),
    projectRoot: PROJECT,
    ...overrides,
  };
}

function unknown(reason: string): { unknown: true; reason: string } {
  return { unknown: true, reason };
}

describe('assembleFacts: needed filter', () => {
  it('returns an empty object and never reads when nothing is needed', () => {
    const readActivity = vi.fn(reader([]));
    expect(assembleFacts(query([], { readActivity }))).toEqual({});
    expect(readActivity).not.toHaveBeenCalled();
  });

  it('does not read session activity for action-only facts', () => {
    const readActivity = vi.fn(reader([]));
    const facts = assembleFacts(query(['action.kind', 'action.tool', 'session.writeTargets'], { readActivity }));
    expect(Object.keys(facts).sort()).toEqual(['action.kind', 'action.tool', 'session.writeTargets']);
    expect(readActivity).not.toHaveBeenCalled();
  });

  it('reads exactly once for any number of activity facts, with the scan limit and cutoff', () => {
    const readActivity = vi.fn(reader([]));
    const facts = assembleFacts(query(
      ['session.hasWrites', 'session.lastWriteAt', 'session.toolFailureStreak', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt'],
      { readActivity, scanLimit: 50 },
    ));
    expect(readActivity).toHaveBeenCalledTimes(1);
    expect(readActivity).toHaveBeenCalledWith('s1', at(10_000), 50);
    expect(Object.keys(facts)).toHaveLength(5);
  });

  it('defaults the scan limit to 2000', () => {
    const readActivity = vi.fn(reader([]));
    assembleFacts(query(['session.hasWrites'], { readActivity }));
    expect(readActivity).toHaveBeenCalledWith('s1', at(10_000), 2000);
  });
});

describe('assembleFacts: action facts', () => {
  it('copies the current action facts', () => {
    const facts = assembleFacts(query(
      ['action.kind', 'action.tool', 'action.targets', 'action.commandClasses', 'action.bashRisk', 'action.isSensitivePath'],
      {},
      { targetPaths: ['src/a.ts'], commandClasses: ['vcs_commit'], bashRisk: 'normal', isSensitivePath: false },
    ));
    expect(facts).toEqual({
      'action.kind': 'execute',
      'action.tool': 'Bash',
      'action.targets': ['src/a.ts'],
      'action.commandClasses': ['vcs_commit'],
      'action.bashRisk': 'normal',
      'action.isSensitivePath': false,
    });
  });

  it('marks fields the host did not provide unknown', () => {
    const facts = assembleFacts(query(['action.targets', 'action.commandClasses', 'action.bashRisk', 'action.isSensitivePath']));
    for (const id of ['action.targets', 'action.commandClasses', 'action.bashRisk', 'action.isSensitivePath'] as const) {
      expect(facts[id]).toEqual(unknown('host_did_not_provide'));
    }
  });

  it('accepts exactly 500 targets and makes 501 unknown without truncating', () => {
    const make = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/f${i}.ts`);
    expect(MAX_ACTION_TARGETS).toBe(500);
    const ok = assembleFacts(query(['action.targets'], {}, { targetPaths: make(500) }));
    expect(ok['action.targets']).toHaveLength(500);
    expect(assembleFacts(query(['action.targets'], {}, { targetPaths: make(501) }))['action.targets']).toEqual(unknown('targets_limit_exceeded'));
  });

  it('never assembles a list the kernel would refuse: MAX_ACTION_TARGETS is within EXPRESSION_LIMITS.maxPathList', () => {
    // The kernel caps pathlist facts at fact coercion (targets_limit_exceeded). If the
    // host cap ever drifted above the kernel cap, the assembler would emit lists the
    // kernel then degrades to unknown — a silent un-enforcement of exactly the largest
    // actions. Drift in the safe direction (host stricter) is acceptable.
    expect(MAX_ACTION_TARGETS).toBeLessThanOrEqual(KERNEL_EXPRESSION_LIMITS.maxPathList);
  });

  it('keeps an empty target list known', () => {
    expect(assembleFacts(query(['action.targets'], {}, { targetPaths: [] }))['action.targets']).toEqual([]);
  });


  it('falls back to a structured normalizedPath only when targetPaths is absent', () => {
    expect(assembleFacts(query(['action.targets'], {}, { normalizedPath: 'src/a.ts', targetEvidence: 'structured_path' }))['action.targets']).toEqual(['src/a.ts']);
    expect(assembleFacts(query(['action.targets'], {}, { targetPaths: ['src/explicit.ts'], normalizedPath: 'src/a.ts', targetEvidence: 'structured_path' }))['action.targets']).toEqual(['src/explicit.ts']);
  });

  it.each([
    ['heuristic evidence', { normalizedPath: 'src/a.ts', targetEvidence: 'heuristic_path' }],
    ['synthetic label', { normalizedPath: '<tool:apply_patch>', targetEvidence: 'synthetic_tool_label' }],
    ['escaping path', { normalizedPath: '../outside.ts', targetEvidence: 'structured_path' }],
    ['absolute path', { normalizedPath: '/outside.ts', targetEvidence: 'structured_path' }],
    ['empty path', { normalizedPath: '', targetEvidence: 'structured_path' }],
  ] as const)('does not invent targets from %s', (_name, current) => {
    expect(assembleFacts(query(['action.targets'], {}, current))['action.targets']).toEqual(unknown('host_did_not_provide'));
  });
});

describe('assembleFacts: session.writeTargets, mode, designGate', () => {
  it('uses the lower bound, or the unavailable reason', () => {
    expect(assembleFacts(query(['session.writeTargets']))['session.writeTargets']).toBe(3);
    const unavailable = assembleFacts(query(['session.writeTargets'], { sessionWriteTargets: { status: 'unavailable', reason: 'session_id_unavailable' } }));
    expect(unavailable['session.writeTargets']).toEqual(unknown('session_id_unavailable'));
  });

  it('mode.latestSituationClass: value, no declaration, or not provided', () => {
    const get = (modeState: FactQuery['modeState']) => assembleFacts(query(['mode.latestSituationClass'], { modeState }))['mode.latestSituationClass'];
    const base: ModeStateFact = {
      version: 1, status: 'absent', acts: {}, scopePaths: null, scopeRevision: null, latestSituationClass: null,
      waiversByRule: {}, remindersByRule: {}, declareHint: null, waiveHint: null, suggestedFile: null,
    };
    expect(get({ ...base, status: 'declared', latestSituationClass: 'high_stakes' })).toBe('high_stakes');
    expect(get(base)).toEqual(unknown('no_declaration'));
    expect(get({ ...base, status: 'unavailable', unavailableReason: 'session_id_invalid' })).toEqual(unknown('mode_state_unavailable'));
    expect(get(undefined)).toEqual(unknown('host_did_not_provide'));
  });

  it('designGate.resolution: value, or unknown for a host without a provider', () => {
    const fact = {
      version: 1, sourceRef: null, revision: null, requiresApproval: true, taskRef: null, specDigest: null, scopeRef: null,
      decisionTaskRef: null, decisionSpecDigest: null, decisionScopeRef: null, resolution: 'approved', revoked: false,
    } as const;
    expect(assembleFacts(query(['designGate.resolution'], { designGate: fact }))['designGate.resolution']).toBe('approved');
    expect(assembleFacts(query(['designGate.resolution']))['designGate.resolution']).toEqual(unknown('host_has_no_design_gate'));
  });
});

describe('assembleFacts: session.hasWrites / lastWriteAt', () => {
  const needed: FactId[] = ['session.hasWrites', 'session.lastWriteAt'];

  it('uses the latest write row, resolved through the tool registry', () => {
    const rows = [bash('ls', 'success', 30), row('Write', 'success', { file_path: 'a.ts' }, 20), row('apply_patch', 'success', {}, 10)];
    expect(assembleFacts(query(needed, { readActivity: reader(rows) }))).toEqual({ 'session.hasWrites': true, 'session.lastWriteAt': at(20) });
  });

  it('ignores a blocked write but counts failure and unknown outcomes', () => {
    const rows = [row('Write', 'blocked', {}, 30), row('Write', 'unknown', {}, 20)];
    expect(assembleFacts(query(needed, { readActivity: reader(rows) }))['session.lastWriteAt']).toBe(at(20));
  });

  it('reports no write as known false with an unknown time when the session was fully scanned', () => {
    expect(assembleFacts(query(needed, { readActivity: reader([bash('ls', 'success', 1)]) }))).toEqual({
      'session.hasWrites': false,
      'session.lastWriteAt': unknown('no_write_in_session'),
    });
    expect(assembleFacts(query(needed, { readActivity: reader([]) }))['session.hasWrites']).toBe(false);
  });

  it('is unknown when no write was found but older rows were cut', () => {
    expect(assembleFacts(query(needed, { readActivity: reader([bash('ls', 'success', 1)], true) }))).toEqual({
      'session.hasWrites': unknown('scan_limit_reached'),
      'session.lastWriteAt': unknown('scan_limit_reached'),
    });
  });

  it('stays known when a write was found even though older rows were cut', () => {
    const facts = assembleFacts(query(needed, { readActivity: reader([row('Write', 'success', {}, 5)], true) }));
    expect(facts).toEqual({ 'session.hasWrites': true, 'session.lastWriteAt': at(5) });
  });
});

describe('assembleFacts: session.toolFailureStreak', () => {
  const needed: FactId[] = ['session.toolFailureStreak', 'session.toolFailureStreakStartAt'];
  const get = (rows: readonly SessionActivityRow[], truncated = false) => assembleFacts(query(needed, { readActivity: reader(rows, truncated) }));

  it('counts consecutive failures of the same tool back to the last success', () => {
    const rows = [bash('a', 'failure', 40), bash('b', 'failure', 30), bash('c', 'failure', 20), bash('d', 'success', 10), bash('e', 'failure', 5)];
    expect(get(rows)).toEqual({ 'session.toolFailureStreak': 3, 'session.toolFailureStreakStartAt': at(20) });
  });

  it('ignores other tools, and neither counts nor breaks on unknown or blocked rows', () => {
    const rows = [
      bash('a', 'failure', 60),
      bash('x', 'unknown', 50),
      bash('y', 'blocked', 45),
      row('Write', 'success', {}, 44),
      bash('b', 'failure', 40),
      bash('z', 'unknown', 30),
      bash('c', 'success', 20),
    ];
    expect(get(rows)).toEqual({ 'session.toolFailureStreak': 2, 'session.toolFailureStreakStartAt': at(40) });
  });

  it('is zero with an unknown start when the latest same-tool row is a success or there is none', () => {
    expect(get([bash('a', 'success', 5)])).toEqual({ 'session.toolFailureStreak': 0, 'session.toolFailureStreakStartAt': unknown('no_failure_streak') });
    expect(get([])).toEqual({ 'session.toolFailureStreak': 0, 'session.toolFailureStreakStartAt': unknown('no_failure_streak') });
  });

  it('is unknown when the scan limit cuts an unterminated streak, but known once a success ends it', () => {
    const failing = [bash('a', 'failure', 30), bash('b', 'failure', 20)];
    expect(get(failing, true)).toEqual({ 'session.toolFailureStreak': unknown('scan_limit_reached'), 'session.toolFailureStreakStartAt': unknown('scan_limit_reached') });
    expect(get([...failing, bash('c', 'success', 10)], true)['session.toolFailureStreak']).toBe(2);
  });
});

describe('assembleFacts: session.previousHighImpactAt', () => {
  const get = (rows: readonly SessionActivityRow[], truncated = false) =>
    assembleFacts(query(['session.previousHighImpactAt'], { readActivity: reader(rows, truncated) }))['session.previousHighImpactAt'];

  it('finds the newest dangerous command', () => {
    expect(get([bash('ls', 'success', 30), bash('rm -rf build', 'success', 20), bash('rm -rf old', 'success', 10)])).toBe(at(20));
  });

  it('finds a history rewrite even when the risk level is not dangerous', () => {
    expect(get([bash('git push --force origin main', 'success', 20), bash('ls', 'success', 10)])).toBe(at(20));
  });

  it('does not count commits, publishes, blocked commands or non-execute rows', () => {
    const rows = [
      bash('git commit -m x', 'success', 40),
      bash('git push origin main', 'success', 30),
      bash('rm -rf build', 'blocked', 20),
      row('Write', 'success', { command: 'rm -rf build' }, 10),
    ];
    expect(get(rows)).toEqual(unknown('no_previous_high_impact'));
  });

  it('is unknown with scan_limit_reached when nothing was found and rows were cut', () => {
    expect(get([bash('ls', 'success', 10)], true)).toEqual(unknown('scan_limit_reached'));
  });

  it('is unknown, not "none", when a newer command cannot be classified', () => {
    expect(get([bash('$TOOL --hard', 'success', 20), bash('git reset --hard', 'success', 10)])).toEqual(unknown('command_unparsed'));
  });

  it('is unknown when the parameters of an execute row are unreadable', () => {
    const broken: SessionActivityRow = { id: 99, toolName: 'Bash', outcome: 'success', paramsJson: '{not json', createdAt: at(5) };
    const result = get([broken]);
    expect(result).toMatchObject({ unknown: true });
    expect(String((result as { reason: string }).reason)).toMatch(/^activity_row_params_invalid:/);
  });
});

describe('assembleFacts: time format and read failures', () => {
  it('normalizes numeric and offset timestamps to ISO strings', () => {
    const rows: SessionActivityRow[] = [
      { id: 2, toolName: 'Write', outcome: 'success', paramsJson: '{}', createdAt: Date.UTC(2026, 0, 1, 1, 0, 0) },
    ];
    expect(assembleFacts(query(['session.lastWriteAt'], { readActivity: reader(rows) }))['session.lastWriteAt']).toBe('2026-01-01T01:00:00.000Z');
    const offset: SessionActivityRow[] = [{ id: 3, toolName: 'Write', outcome: 'success', paramsJson: '{}', createdAt: '2026-01-01T09:00:00+08:00' }];
    expect(assembleFacts(query(['session.lastWriteAt'], { readActivity: reader(offset) }))['session.lastWriteAt']).toBe('2026-01-01T01:00:00.000Z');
  });

  it('makes only the time unknown when created_at cannot be parsed', () => {
    const rows: SessionActivityRow[] = [{ id: 3, toolName: 'Write', outcome: 'success', paramsJson: '{}', createdAt: 'yesterday-ish' }];
    expect(assembleFacts(query(['session.hasWrites', 'session.lastWriteAt'], { readActivity: reader(rows) }))).toEqual({
      'session.hasWrites': true,
      'session.lastWriteAt': unknown('created_at_unparseable'),
    });
  });

  const activity: FactId[] = ['session.hasWrites', 'session.lastWriteAt', 'session.toolFailureStreak', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt'];

  it('turns a reader error into unknown activity facts with a bounded reason, and leaves other facts alone', () => {
    const boom = (): never => { throw new Error(`disk ${'x'.repeat(500)}`); };
    const facts = assembleFacts(query([...activity, 'action.kind'], { readActivity: boom }));
    for (const id of activity) {
      const value = facts[id] as { unknown: true; reason: string };
      expect(value.unknown).toBe(true);
      expect(value.reason.startsWith('session_activity_read_failed:disk ')).toBe(true);
      expect(value.reason.length).toBeLessThanOrEqual(300);
    }
    expect(facts['action.kind']).toBe('execute');
  });

  it('rejects malformed reader output instead of guessing', () => {
    const facts = assembleFacts(query(activity, { readActivity: (() => ({ rows: [{ id: 1 }], truncated: false })) as unknown as ReadSessionActivityRows }));
    expect(facts['session.hasWrites']).toEqual(unknown('session_activity_rows_malformed'));
    const tooMany = assembleFacts(query(activity, { scanLimit: 1, readActivity: reader([bash('a', 'success', 2), bash('b', 'success', 1)]) }));
    expect(tooMany['session.hasWrites']).toEqual(unknown('session_activity_rows_exceed_limit'));
  });

  it('rejects an invalid scan limit and an empty session id without reading', () => {
    const readActivity = vi.fn(reader([]));
    expect(assembleFacts(query(['session.hasWrites'], { readActivity, scanLimit: 0 }))['session.hasWrites']).toEqual(unknown('scan_limit_invalid'));
    expect(assembleFacts(query(['session.hasWrites'], { readActivity, sessionId: '  ' }))['session.hasWrites']).toEqual(unknown('session_id_unavailable'));
    expect(readActivity).not.toHaveBeenCalled();
  });
});

describe('assembleFacts: history', () => {
  const call = (sequenceId: number, toolName: string, canonicalKind: 'write' | 'execute' | 'read', outcome: 'success' | 'failure' | 'blocked' | 'unknown', paramsSummary: Record<string, unknown>) =>
    ({ sequenceId, toolName, canonicalKind, normalizedPath: null, paramsSummary, outcome });
  const get = (history: RuleHistoryWindow | undefined) => assembleFacts(query(['history'], { history })).history;

  it('converts window calls to rows, newest first, with command classes and provable targets', () => {
    const history: RuleHistoryWindow = {
      status: 'available',
      truncated: false,
      calls: [
        call(1, 'Write', 'write', 'success', { file_path: 'src/a.ts' }),
        call(2, 'Bash', 'execute', 'failure', { command: 'git commit -m x && git push --force' }),
        call(3, 'Write', 'write', 'unknown', { file_path: path.join(PROJECT, 'src', 'b.ts') }),
        call(4, 'Read', 'read', 'success', { file_path: 'src/c.ts' }),
        call(5, 'Bash', 'execute', 'blocked', { command: 'git commit -m y' }),
        call(6, 'Bash', 'execute', 'success', { command: 'echo $(date)' }),
        call(7, 'Bash', 'execute', 'success', {}),
      ],
    };
    expect(get(history)).toEqual([
      { kind: 'execute', tool: 'Bash', outcome: 'success', commandClasses: [], targets: [] },
      { kind: 'execute', tool: 'Bash', outcome: 'success', commandClasses: [], targets: [] },
      { kind: 'read', tool: 'Read', outcome: 'success', commandClasses: [], targets: [] },
      { kind: 'write', tool: 'Write', outcome: 'unknown', commandClasses: [], targets: ['src/b.ts'] },
      { kind: 'execute', tool: 'Bash', outcome: 'failure', commandClasses: ['vcs_commit', 'vcs_rewrite'], targets: [] },
      { kind: 'write', tool: 'Write', outcome: 'success', commandClasses: [], targets: ['src/a.ts'] },
    ]);
  });

  it('drops targets whose directory cannot be proven', () => {
    const history: RuleHistoryWindow = {
      status: 'available',
      truncated: false,
      calls: [call(1, 'Write', 'write', 'success', { file_path: '<path:x.ts>' }), call(2, 'Write', 'write', 'success', { file_path: '../outside.ts' })],
    };
    expect(get(history)).toEqual([
      { kind: 'write', tool: 'Write', outcome: 'success', commandClasses: [], targets: [] },
      { kind: 'write', tool: 'Write', outcome: 'success', commandClasses: [], targets: [] },
    ]);
  });

  it('is unknown when the host provided no window or the window is unavailable', () => {
    expect(get(undefined)).toEqual(unknown('host_did_not_provide'));
    expect(get({ status: 'unavailable', unavailableReason: 'db_down', truncated: false, calls: [] })).toEqual(unknown('history_unavailable:db_down'));
  });
});

describe('assembleFacts: only needed facts', () => {
  it('emits every catalog fact when all are needed and nothing else otherwise', () => {
    expect(Object.keys(assembleFacts(query(ALL_FACTS))).sort()).toEqual([...ALL_FACTS].sort());
    expect(Object.keys(assembleFacts(query(['history', 'session.hasWrites'])))).toEqual(['session.hasWrites', 'history']);
  });
});

describe('createWorkspaceSessionActivityRowReader (real SQLite)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  interface Seed {
    session?: string;
    tool: string;
    params?: Record<string, unknown>;
    outcome?: string;
    createdAt: string;
    projectDir?: string | null;
    hostKind?: string | null;
    toolUseId?: string | null;
  }

  function setup(seeds: Seed[]): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-fa-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, '.state'));
    const db = new Database(path.join(root, '.state', 'trajectory.db'));
    applyTrajectorySchemaBase(db);
    const insert = db.prepare(`INSERT INTO tool_calls
      (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const seed of seeds) {
      insert.run(
        seed.session ?? 's1', seed.tool, seed.outcome ?? 'success', JSON.stringify(seed.params ?? {}), seed.createdAt,
        seed.projectDir === undefined ? PROJECT : seed.projectDir,
        seed.hostKind === undefined ? 'codex' : seed.hostKind,
        seed.toolUseId === undefined ? null : seed.toolUseId,
      );
    }
    db.close();
    return root;
  }

  const read = (workspace: string, limit = 2000, opts: { hostKind?: string; beforeKey?: string | number } = {}) =>
    createWorkspaceSessionActivityRowReader(workspace, { projectDir: PROJECT, hostKind: opts.hostKind ?? 'codex', excludeToolUseId: 'current' })(
      's1', opts.beforeKey ?? at(10_000), limit);

  it('returns newest-first rows scoped by project, host, session, cutoff and current tool_use_id', () => {
    const workspace = setup([
      { tool: 'Write', createdAt: at(1) },
      { tool: 'Bash', createdAt: at(2), outcome: 'failure' },
      { tool: 'Read', createdAt: at(3), projectDir: path.resolve(os.tmpdir(), 'pd-fa-other') },
      { tool: 'Read', createdAt: at(4), projectDir: null },
      { tool: 'Read', createdAt: at(5), hostKind: 'workbuddy' },
      { tool: 'Read', createdAt: at(6), hostKind: null },
      { tool: 'Read', createdAt: at(7), session: 's2' },
      { tool: 'Read', createdAt: at(20_000) },
      { tool: 'Read', createdAt: at(8), toolUseId: 'current' },
      { tool: 'Write', createdAt: at(9), outcome: 'blocked' },
    ]);
    const result = read(workspace);
    expect(result.truncated).toBe(false);
    expect(result.rows.map((r) => [r.toolName, r.outcome, r.createdAt])).toEqual([
      ['Write', 'blocked', at(9)],
      ['Bash', 'failure', at(2)],
      ['Write', 'success', at(1)],
    ]);
    expect(read(workspace, 2000, { hostKind: 'workbuddy' }).rows.map((r) => r.toolName)).toEqual(['Read']);
  });

  it('applies the limit with one extra row to report truncation', () => {
    const workspace = setup(Array.from({ length: 5 }, (_, i) => ({ tool: 'Bash', createdAt: at(i + 1) })));
    const cut = read(workspace, 3);
    expect(cut.rows.map((r) => r.createdAt)).toEqual([at(5), at(4), at(3)]);
    expect(cut.truncated).toBe(true);
    expect(read(workspace, 5).truncated).toBe(false);
    expect(read(workspace, 5).rows).toHaveLength(5);
  });

  it('breaks created_at ties by id, newest id first', () => {
    const workspace = setup([{ tool: 'Write', createdAt: at(1) }, { tool: 'Bash', createdAt: at(1) }]);
    expect(read(workspace).rows.map((r) => r.toolName)).toEqual(['Bash', 'Write']);
  });

  it('throws on a missing database, a non-string cutoff or an invalid limit instead of returning empty', () => {
    expect(() => read(path.join(os.tmpdir(), 'pd-fa-does-not-exist'))).toThrow();
    const workspace = setup([]);
    expect(() => read(workspace, 2000, { beforeKey: 7 })).toThrow('history_cutoff_invalid');
    expect(() => read(workspace, 0)).toThrow('history_limit_invalid');
  });

  it('feeds the assembler end to end', () => {
    const workspace = setup([
      { tool: 'Bash', createdAt: at(1), params: { command: 'git push --force' } },
      { tool: 'Bash', createdAt: at(2), outcome: 'failure', params: { command: 'make' } },
      { tool: 'Bash', createdAt: at(3), outcome: 'failure', params: { command: 'make' } },
    ]);
    const facts = assembleFacts(query(
      ['session.toolFailureStreak', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt', 'session.hasWrites'],
      { readActivity: createWorkspaceSessionActivityRowReader(workspace, { projectDir: PROJECT, hostKind: 'codex', excludeToolUseId: 'current' }) },
    ));
    expect(facts).toEqual({
      'session.toolFailureStreak': 2,
      'session.toolFailureStreakStartAt': at(2),
      'session.previousHighImpactAt': at(1),
      'session.hasWrites': false,
    });
  });
});
