/**
 * Mode-state fact loader (SPEC-PD-RULE-POLICY-001 Requirement 8; design.md §8).
 *
 * Real temp state.db, real Mode_Store and Decision_Ledger writes. The pd binary
 * resolution tests inject a fake environment pointing at a temp "home"; they
 * never touch the real installation directory.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { identifyRecoveryControl } from '@principles/core/runtime/internalization/bash-risk';
import { validateRuleContextV2, UNAVAILABLE_RULE_CONTEXT } from '@principles/core/runtime/internalization/rule-context-v2';
import {
  SqliteDecisionLedgerStore,
  SqliteModeDeclarationStore,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { buildRuleHostAction } from '@principles/core/runtime/internalization/rule-host-input-builder';
import { loadModeStateFact, resolveTrustedPdBinary, toScopeKeys, type ModeStateQuery } from '../src/mode-state-facts.js';

const SESSION = 'abcdef123456-s1';
const T = (minute: number): Date => new Date(Date.UTC(2026, 11, 5, 10, minute, 0));
const POSIX_PD = '/opt/principles-disciple/bin/pd';
/** Installer shims as `path.resolve` spells them on Windows; the second sits under a profile with a space. */
const WINDOWS_PD = 'C:\\Users\\Me\\.pd\\runtime\\bin\\pd.cmd';
const WINDOWS_SPACED_PD = 'C:\\Program Files\\Principles Disciple\\.pd\\runtime\\bin\\pd.cmd';

let gov = '';
let project = '';
let connection: SqliteConnection;
let modeStore: SqliteModeDeclarationStore;
let ledger: SqliteDecisionLedgerStore;

beforeEach(() => {
  gov = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-state-'));
  project = path.join(gov, 'project');
  fs.mkdirSync(project, { recursive: true });
  connection = new SqliteConnection(gov);
  connection.getDb();
  modeStore = new SqliteModeDeclarationStore(connection);
  ledger = new SqliteDecisionLedgerStore(connection);
});

afterEach(() => {
  connection.close();
  fs.rmSync(gov, { recursive: true, force: true });
});

function query(overrides: Partial<ModeStateQuery> = {}): ModeStateQuery {
  return {
    governanceDb: connection,
    projectRoot: project,
    hostKind: 'codex',
    hostSessionId: SESSION,
    governanceWorkspaceDir: gov,
    // A proven shim unless a test names another one or none: hints are part of what is read.
    pdBin: POSIX_PD,
    ruleIds: ['rule-a'],
    ...overrides,
  };
}

function verifyAct(result = 'pass'): Record<string, unknown> {
  return { checks: [{ what: 'unit tests', how: 'vitest', result }], gaps: [] };
}

function declaration(acts: Record<string, unknown>, situation = 'substantial'): Record<string, unknown> {
  return {
    version: 2,
    situation: { class: situation, reason: 'test' },
    mode: 'plan',
    acts,
    decisionBasis: {
      principles: [],
      rationale: 'Test declaration for mode-state fact loading.',
    },
  };
}

function declare(
  minute: number,
  acts: Record<string, unknown>,
  extra: {
    situation?: string;
    required?: Record<string, readonly string[]>;
    crossCheck?: { acts: Record<string, { kind: 'reference' | 'command'; score: number | null }>; principles?: { status: 'checked' | 'unavailable'; entries: { principleId: string; status: 'active_in_workspace' | 'inactive_in_workspace' | 'unknown_id' }[] } };
  } = {},
) {
  return modeStore.declare({
    hostKind: 'codex',
    projectWorkspacePath: project,
    hostSessionId: SESSION,
    declaration: declaration(acts, extra.situation),
    requiredCustomCheckIds: extra.required === undefined ? undefined : { clarify: [], investigate: [], weigh: [], anticipate: [], diagnose: [], scope: [], verify: [], escalate: [], ...extra.required },
    crossCheck: extra.crossCheck,
    now: T(minute),
  });
}

function waive(minute: number, ruleId: string) {
  return modeStore.waive({
    hostKind: 'codex',
    projectWorkspacePath: project,
    hostSessionId: SESSION,
    waiver: { ruleId, reason: 'This rule does not apply because only documents change here.' },
    now: T(minute),
  });
}

function remind(minute: number, ruleId: string, mode: 'live' | 'shadow' = 'live') {
  return ledger.recordDecision({
    ruleId,
    ruleLineageId: `lineage-${ruleId}`,
    artifactId: 'artifact-1',
    activationId: 'activation-1',
    mode,
    hostKind: 'codex',
    projectWorkspacePath: project,
    hostSessionId: SESSION,
    toolCallId: `call-${minute}`,
    exprResult: 'true',
    conclusion: 'remind',
    missing: { acts: [], customChecks: [] },
    trace: { conditions: [], unknownFacts: [], notes: [] },
    facts: {},
    advisoryDelivered: true,
  }, T(minute));
}

function assertValid(modeState: unknown): void {
  const result = validateRuleContextV2({ ...UNAVAILABLE_RULE_CONTEXT, facts: { ...UNAVAILABLE_RULE_CONTEXT.facts, modeState } });
  expect(result).toEqual({ valid: true, errors: [] });
}

describe('loadModeStateFact', () => {
  it('reports absent with hints when nothing is registered', () => {
    const fact = loadModeStateFact(query());
    expect(fact.status).toBe('absent');
    expect(fact.acts).toEqual({});
    expect(fact.scopePaths).toBeNull();
    expect(fact.scopeRevision).toBeNull();
    expect(fact.latestSituationClass).toBeNull();
    expect(fact.declareHint).not.toBeNull();
    expect(fact.waiveHint).not.toBeNull();
    expect(fact.suggestedFile).toBe('.principles/modes/mode-abcdef12.json');
    assertValid(fact);
  });

  it('reports declared with the latest registration of every act', () => {
    declare(1, { scope: { inScope: ['src/a.ts'], outOfScope: ['rest'] }, verify: verifyAct('fail') }, { situation: 'routine' });
    const second = declare(2, { verify: verifyAct('pass') }, { situation: 'high_stakes', crossCheck: { acts: { verify: { kind: 'command', score: 0.5 } } } });
    const fact = loadModeStateFact(query());
    expect(fact.status).toBe('declared');
    expect(Object.keys(fact.acts).sort()).toEqual(['scope', 'verify']);
    expect(fact.acts.verify).toEqual({
      recordedAt: second.recordedAt,
      revision: 2,
      customAnswerIds: [],
      crossCheck: { kind: 'command', score: 0.5 },
    });
    expect(fact.acts.scope).toMatchObject({ revision: 1, recordedAt: T(1).toISOString() });
    expect(fact.acts.scope).not.toHaveProperty('crossCheck');
    expect(fact.latestSituationClass).toBe('high_stakes');
    assertValid(fact);
  });

  it('collects the follow-up answer ids of the latest registration of an act', () => {
    declare(1, { verify: { ...verifyAct(), customAnswers: { old: 'x' } } }, { required: { verify: ['old'] } });
    declare(2, { verify: { ...verifyAct(), customAnswers: { c1: 'one', c2: 'two' } } }, { required: { verify: ['c1', 'c2'] } });
    const fact = loadModeStateFact(query());
    expect([...(fact.acts.verify?.customAnswerIds ?? [])].sort()).toEqual(['c1', 'c2']);
    assertValid(fact);
  });

  it('takes the scope from the latest declaration that has one, as policy keys', () => {
    declare(1, { scope: { inScope: ['src/a.ts', 'docs'], outOfScope: [] } });
    declare(2, { scope: { inScope: ['.\\src\\b', 'lib/x.ts'], outOfScope: [] } });
    declare(3, { verify: verifyAct() });
    const fact = loadModeStateFact(query());
    expect(fact.scopePaths).toEqual(['src/b', 'lib/x.ts']);
    expect(fact.scopeRevision).toBe(2);
    assertValid(fact);
  });

  it('lowercases scope keys only on a win32 host, like every other policy path key', () => {
    declare(1, { scope: { inScope: ['Src/A.ts'], outOfScope: [] } });
    expect(loadModeStateFact(query()).scopePaths).toEqual([process.platform === 'win32' ? 'src/a.ts' : 'Src/A.ts']);
  });

  it('treats a scope as untrusted (null) when any entry cannot be converted to a policy key', () => {
    expect(toScopeKeys(['src/a.ts', 'lib'], '/p', 'linux')).toEqual(['src/a.ts', 'lib']);
    expect(toScopeKeys(['src/a.ts', '../escape'], '/p', 'linux')).toBeNull();
    expect(toScopeKeys(['src/a.ts', ''], '/p', 'linux')).toBeNull();
    expect(toScopeKeys(['src/a.ts'], 'relative-root', 'linux')).toBeNull();
    expect(toScopeKeys([], '/p', 'linux')).toBeNull();
  });
  it('groups waivers per rule, ascending, and keeps only live reminders of the requested rules', () => {
    declare(1, { verify: verifyAct() });
    waive(6, 'rule-a');
    waive(4, 'rule-a');
    waive(5, 'rule-b');
    remind(9, 'rule-a');
    remind(7, 'rule-a');
    remind(8, 'rule-a', 'shadow');
    remind(10, 'rule-other');
    const fact = loadModeStateFact(query({ ruleIds: ['rule-a', 'rule-b'] }));
    expect(fact.waiversByRule).toEqual({
      'rule-a': [T(4).toISOString(), T(6).toISOString()],
      'rule-b': [T(5).toISOString()],
    });
    expect(fact.remindersByRule).toEqual({ 'rule-a': [T(7).toISOString(), T(9).toISOString()] });
    assertValid(fact);
  });

  it('reports absent (not declared) with waivers when only waivers exist', () => {
    waive(1, 'rule-a');
    const fact = loadModeStateFact(query());
    expect(fact.status).toBe('absent');
    expect(fact.waiversByRule).toEqual({ 'rule-a': [T(1).toISOString()] });
    assertValid(fact);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['unknown', 'unknown'],
    ['placeholder', 'openclaw:session-unavailable'],
    ['padded', ' s1 '],
  ])('is unavailable without hints for a %s session id', (_label, hostSessionId) => {
    const fact = loadModeStateFact(query({ hostSessionId }));
    expect(fact.status).toBe('unavailable');
    expect(fact.unavailableReason).toContain('session_id_invalid');
    expect(fact.declareHint).toBeNull();
    expect(fact.waiveHint).toBeNull();
    expect(fact.suggestedFile).toBeNull();
    assertValid(fact);
  });

  it('is unavailable with a bounded reason when the store cannot be opened', () => {
    declare(1, { verify: verifyAct() });
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-state-missing-'));
    const unreadable = new SqliteConnection({ workspaceDir: missing, readonly: true, bootstrapIfMissing: false });
    try {
      const fact = loadModeStateFact(query({ governanceDb: unreadable }));
      expect(fact.status).toBe('unavailable');
      expect(fact.unavailableReason?.startsWith('mode_state_read_failed')).toBe(true);
      expect((fact.unavailableReason ?? '').length).toBeLessThanOrEqual(300);
      expect(fact.declareHint).toBeNull();
      expect(fact.waiveHint).toBeNull();
      assertValid(fact);
    } finally {
      unreadable.close();
      fs.rmSync(missing, { recursive: true, force: true });
    }
  });

  it('is unavailable when a stored row is damaged instead of skipping it', () => {
    declare(1, { verify: verifyAct() });
    const db = connection.getDb();
    // Simulate on-disk damage: the append-only triggers would (rightly) refuse this update.
    const triggers: unknown[] = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'mode_declarations'").all();
    for (const trigger of triggers) {
      if (typeof trigger === 'object' && trigger !== null && 'name' in trigger && typeof trigger.name === 'string') db.exec('DROP TRIGGER "' + trigger.name + '"');
    }
    db.prepare('UPDATE mode_declarations SET content_digest = ?').run('0'.repeat(64));
    const fact = loadModeStateFact(query());
    expect(fact.status).toBe('unavailable');
    expect(fact.unavailableReason).toContain('mode_state_read_failed');
    assertValid(fact);
  });
  it('truncates a long failure reason to 300 characters', () => {
    class ThrowingConnection extends SqliteConnection {
      override getDb(): never {
        throw new Error('x'.repeat(2000));
      }
    }
    const throwing = new ThrowingConnection(gov);
    const fact = loadModeStateFact(query({ governanceDb: throwing }));
    expect(fact.status).toBe('unavailable');
    expect(fact.unavailableReason?.length).toBe(300);
    assertValid(fact);
  });
});

describe('hints', () => {
  it('builds the declare and waive commands from host values only', () => {
    const fact = loadModeStateFact(query({ pdBin: POSIX_PD, labelHint: 'Plan The Change!' }));
    expect(fact.suggestedFile).toBe('.principles/modes/plan-the-change-abcdef12.json');
    expect(fact.declareHint).toBe(`${POSIX_PD} mode declare --workspace "${gov}" --project "${project}" --session "${SESSION}" --file "${fact.suggestedFile}"`);
    // The reason is never part of the command: the agent writes it into a file of the never-blocked modes directory.
    expect(fact.waiveHint).toBe(`${POSIX_PD} mode waive --workspace "${gov}" --project "${project}" --session "${SESSION}" --rule "__RULE_ID__" --reason-file ".principles/modes/waive-plan-the-change-abcdef12.txt"`);
    expect(fact.waiveHint).not.toContain('--reason ');
  });

  it('omits recovery hints without making mode state unavailable when pd is unproven', () => {
    const fact = loadModeStateFact(query({ pdBin: null }));
    expect(fact.status).toBe('absent');
    expect(fact.declareHint).toBeNull();
    expect(fact.waiveHint).toBeNull();
    expect(fact.suggestedFile).toBeNull();
    assertValid(fact);
  });

  it('never puts reason text on a command line: the hint only names the file the reason goes into', () => {
    const hint = String(loadModeStateFact({ ...query(), pdBin: POSIX_PD }).waiveHint);
    expect(hint).toContain('--reason-file ".principles/modes/waive-mode-abcdef12.txt"');
    expect(hint).not.toContain('--reason ');
    // Paths, ids and a file name only: there is nothing left a shell could read as anything but text.
    expect(hint).toMatch(/^\/[^\s"<>$`&|;()]* mode waive (?:--[\w-]+ "[A-Za-z0-9_.\/:\\ -]+" ?)+$/);
  });

  it('falls back to "mode" when the label has no usable characters', () => {
    expect(loadModeStateFact(query({ labelHint: '先查证' })).suggestedFile).toMatch(/^\.principles\/modes\/mode-/);
  });

  it('writes a POSIX shim with a space in its path inside double quotes', () => {
    const spaced = '/opt/principles disciple/bin/pd';
    const fact = loadModeStateFact(query({ pdBin: spaced }));
    expect(fact.declareHint?.startsWith(`"${spaced}" mode declare --workspace`)).toBe(true);
  });

  it('writes a Windows shim bare, and behind the PowerShell call operator when its path has a space', () => {
    const bare = loadModeStateFact(query({ pdBin: WINDOWS_PD }));
    expect(bare.declareHint?.startsWith(`${WINDOWS_PD} mode declare --workspace`)).toBe(true);
    const spaced = loadModeStateFact(query({ pdBin: WINDOWS_SPACED_PD }));
    expect(spaced.declareHint?.startsWith(`& "${WINDOWS_SPACED_PD}" mode declare --workspace`)).toBe(true);
    expect(spaced.waiveHint?.startsWith(`& "${WINDOWS_SPACED_PD}" mode waive --workspace`)).toBe(true);
  });

  it.each([
    ['double quote in session id', { hostSessionId: 'a"b' }],
    ['command substitution in project', { projectRoot: '/tmp/$(whoami)' }],
    ['backtick in workspace', { governanceWorkspaceDir: '/tmp/`id`' }],
    ['newline in project', { projectRoot: '/tmp/a\nb' }],
    ['unsafe pd binary', { pdBin: 'pd; rm -rf /' }],
    ['a relative pd binary', { pdBin: 'pd' }],
    ['a percent in a Windows shim path (cmd.exe expands it)', { pdBin: 'C:\\Users\\a%b\\.pd\\runtime\\bin\\pd.cmd' }],
    ['a percent in a Windows workspace path', { pdBin: WINDOWS_PD, governanceWorkspaceDir: 'C:\\Users\\a%b\\proj\\.pd' }],
  ] as const)('refuses %s with hint_unsafe_value', (_label, patch) => {
    const fact = loadModeStateFact(query(patch));
    expect(fact.status).toBe('unavailable');
    expect(fact.unavailableReason).toContain('hint_unsafe_value');
    expect(fact.declareHint).toBeNull();
    expect(fact.waiveHint).toBeNull();
    assertValid(fact);
  });
});

/**
 * RulePolicy audit R1 (P0): hints are written by core's recovery-command renderer, the one
 * module that also reads commands back. Before R1 host-runtime spelled the command word
 * itself: on Windows it printed an unquoted backslash path its own recogniser refused
 * (rules then blocked the very command the block message told the host to run), and a
 * profile with a space produced a quoted path PowerShell cannot call. ERR-180: the test
 * feeds the EMITTED string to the real recogniser, not a constant built beside it.
 */
describe('hints and the recogniser share one command format (RulePolicy audit R1)', () => {
  it.each([
    [POSIX_PD],
    ['/opt/principles disciple/bin/pd'],
    [WINDOWS_PD],
    [WINDOWS_SPACED_PD],
  ])('every hint built for %s is a recovery control for the gate that prints it', (pdBin) => {
    const fact = loadModeStateFact(query({ pdBin, labelHint: 'Plan The Change!' }));
    expect(fact.status).toBe('absent');
    // The message renderer substitutes the rule being blocked for the placeholder.
    const declare = String(fact.declareHint);
    const waive = String(fact.waiveHint).replace('__RULE_ID__', 'rule-a');
    expect(identifyRecoveryControl(declare, [pdBin])).toBe('mode_declare');
    expect(identifyRecoveryControl(waive, [pdBin])).toBe('mode_waive');
    const options = { canonicalKind: 'execute' as const, trustedPdBinaries: [pdBin] };
    expect(buildRuleHostAction('Bash', { command: declare }, project, options).recoveryControl).toBe('mode_declare');
    expect(buildRuleHostAction('Bash', { command: waive }, project, options).recoveryControl).toBe('mode_waive');
    // And without the host's proof of the installed shim the same text is nobody's recovery control.
    expect(identifyRecoveryControl(declare)).toBeUndefined();
    expect(identifyRecoveryControl(waive, [pdBin === POSIX_PD ? WINDOWS_PD : POSIX_PD])).toBeUndefined();
  });

  it('stays recognised when the workspace path contains spaces', () => {
    const pdBin = WINDOWS_PD;
    const fact = loadModeStateFact(query({ pdBin, governanceWorkspaceDir: path.join(gov, 'gov dir with spaces') }));
    expect(fact.declareHint).toContain(`--workspace "${path.join(gov, 'gov dir with spaces')}"`);
    expect(identifyRecoveryControl(String(fact.declareHint), [pdBin])).toBe('mode_declare');
  });
});

describe('resolveTrustedPdBinary', () => {
  let home = '';
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-home-'));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  function install(file: string): string {
    const bin = path.join(home, '.pd', 'runtime', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const target = path.join(bin, file);
    fs.writeFileSync(target, '#!/bin/sh\n', 'utf8');
    return target;
  }

  it('returns the installed shim as the only trusted path', () => {
    const shim = install('pd.cmd');
    const resolved = resolveTrustedPdBinary({ HOME: home }, 'win32');
    expect(resolved).toMatchObject({ source: 'installed_runtime', trusted: [path.resolve(shim)] });
  });

  it('uses the extensionless shim on posix hosts', () => {
    const shim = install('pd');
    expect(resolveTrustedPdBinary({ HOME: home }, 'linux')).toMatchObject({ trusted: [path.resolve(shim)] });
  });

  it('keeps the raw spaced path in trusted: quoting a command is the renderer\'s job, not the resolver\'s', () => {
    const spaced = path.join(home, 'with space');
    fs.mkdirSync(path.join(spaced, '.pd', 'runtime', 'bin'), { recursive: true });
    const shim = path.join(spaced, '.pd', 'runtime', 'bin', 'pd');
    fs.writeFileSync(shim, '', 'utf8');
    const resolved = resolveTrustedPdBinary({ HOME: spaced }, 'linux');
    expect(resolved.trusted).toEqual([path.resolve(shim)]);
  });

  it('trusts nothing (PATH lookup) when no shim is installed, saying why', () => {
    const resolved = resolveTrustedPdBinary({ HOME: home }, 'linux');
    expect(resolved).toMatchObject({ trusted: [], source: 'path_lookup' });
    expect(resolved.reason).toContain('shim_not_found');
  });

  it('trusts nothing when the PD home cannot be resolved', () => {
    const resolved = resolveTrustedPdBinary({ HOME: home, PD_EXPERIMENT_ROOT: 'relative/root' }, 'linux');
    expect(resolved).toMatchObject({ trusted: [], source: 'path_lookup' });
    expect(resolved.reason).toContain('pd_home_unresolved');
  });

  it('does not treat a directory named like the shim as the shim', () => {
    fs.mkdirSync(path.join(home, '.pd', 'runtime', 'bin', 'pd'), { recursive: true });
    expect(resolveTrustedPdBinary({ HOME: home }, 'linux').source).toBe('path_lookup');
  });

  it('writes nothing under the home it inspects', () => {
    install('pd');
    const before = fs.readdirSync(home, { recursive: true }).sort();
    resolveTrustedPdBinary({ HOME: home }, 'linux');
    expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
  });
});

describe('toScopeKeys realpath canonicalization', () => {
  it('resolves a directory symlink/junction in inScope to match canonical target keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-scope-alias-'));
    try {
      const realSrc = path.join(dir, 'src');
      fs.mkdirSync(realSrc, { recursive: true });
      fs.writeFileSync(path.join(realSrc, 'a.ts'), 'export const a = 1;\n');
      fs.symlinkSync(realSrc, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(toScopeKeys(['linked'], dir, process.platform)).toEqual(['src']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('pre-occurrence native mode projection for independent replay', () => {
  it('uses only same-scope declarations before the physical action', () => {
    const baseline = declare(2, { verify: verifyAct('fail') }, { situation: 'routine' });
    const later = declare(4, { verify: verifyAct('pass') }, { situation: 'high_stakes' });
    modeStore.declare({
      hostKind: 'workbuddy', projectWorkspacePath: project, hostSessionId: SESSION,
      declaration: declaration({verify:verifyAct('pass')}), now:T(1),
    });
    expect(loadModeStateFact(query({beforeNativeOccurrenceAt:T(1).toISOString()})).status).toBe('absent');
    const earlier = loadModeStateFact(query({beforeNativeOccurrenceAt:T(3).toISOString()}));
    expect(earlier.status).toBe('declared');
    expect(earlier.acts.verify?.revision).toBe(baseline.revision);
    expect(loadModeStateFact(query()).acts.verify?.revision).toBe(later.revision);
  });

  it('fails closed instead of reading simultaneous or malformed occurrences as earlier', () => {
    declare(3, { verify: verifyAct('pass') });
    expect(loadModeStateFact(query({beforeNativeOccurrenceAt:T(3).toISOString()}))).toMatchObject({
      status:'unavailable',unavailableReason:'native_occurrence_order_unverified',
    });
    expect(loadModeStateFact(query({beforeNativeOccurrenceAt:'not-a-host-timestamp'}))).toMatchObject({
      status:'unavailable',unavailableReason:'native_occurrence_boundary_unverified',
    });
  });
});
