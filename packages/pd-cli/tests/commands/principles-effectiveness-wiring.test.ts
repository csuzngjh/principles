/**
 * Parser-level tests for `pd principles effectiveness` (CLI gate rule 7).
 *
 * Mirrors `principles-stats-wiring.test.ts`. Exercises the real
 * `registerPrinciplesCommand` helper — the single source of truth
 * `src/program.ts` registers — so a missing registration, a flag typo or an
 * accidental extra option fails here at parseAsync time, not at dispatch.
 *
 * Covers:
 *   - the `effectiveness` subcommand exists under `principles`
 *   - its option surface is exactly --principle-id, -w/--workspace, --json, --follow-up
 *     (the SPEC's Phase 5 non-goal "no new CLI arguments" is honoured by
 *     reusing option names that already exist on sibling commands)
 *   - --no-json, --dry-run, --confirm and --days are NOT registered
 *   - the real registered action handles a missing --principle-id itself:
 *     exit code 1 + structured stderr, no unhandled rejection (cli-2)
 *
 * Handler-level behavior is covered by principles-effectiveness.test.ts and
 * principles-effectiveness-failures.test.ts.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';

import { registerPrinciplesCommand } from '../../src/commands/principles-stats.js';

type ActionOptions = Record<string, unknown>;

interface CapturedAction {
  opts: ActionOptions | null;
}

function freshProgram(): Command {
  const program = new Command();
  program.name('pd').exitOverride();
  return program;
}

function findEffectiveness(program: Command): Command | undefined {
  return registerPrinciplesCommand(program).commands.find((c) => c.name() === 'effectiveness');
}

function registerWithCapture(program: Command, state: CapturedAction): Command {
  const principles = registerPrinciplesCommand(program);
  const effectivenessCmd = principles.commands.find((c) => c.name() === 'effectiveness');
  if (!effectivenessCmd) throw new Error('effectiveness subcommand not registered');
  effectivenessCmd.action(function captureAction(...args: unknown[]): void {
    let optsArg: unknown = null;
    for (let i = args.length - 1; i >= 0; i--) {
      const arg: unknown = args[i];
      if (arg !== null && typeof arg === 'object' && !(arg instanceof Command)) {
        optsArg = arg;
        break;
      }
    }
    state.opts = optsArg !== null && typeof optsArg === 'object' ? (optsArg as ActionOptions) : {};
  });
  return effectivenessCmd;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pd principles effectiveness — registration and flag wiring (CLI gate rule 7)', () => {
  it('registers the effectiveness subcommand under the principles group', () => {
    const cmd = findEffectiveness(freshProgram());
    expect(cmd).toBeDefined();
    expect(cmd?.description()).toContain('read-only');
  });

  it('keeps the sibling stats subcommand intact', () => {
    const program = freshProgram();
    const principles = registerPrinciplesCommand(program);
    expect(principles.commands.map((c) => c.name())).toEqual(['stats', 'effectiveness', 'list', 'show']);
  });

  it('exposes exactly --follow-up, --principle-id, -w/--workspace and --json — no other option', () => {
    const cmd = findEffectiveness(freshProgram());
    const longFlags = cmd?.options.map((o) => o.long).sort();
    expect(longFlags).toEqual(['--follow-up', '--json', '--principle-id', '--workspace']);
  });

  it('registers -w as the shorthand of --workspace', () => {
    const cmd = findEffectiveness(freshProgram());
    const opt = cmd?.options.find((o) => o.short === '-w');
    expect(opt).toBeDefined();
    expect(opt?.long).toBe('--workspace');
    // Exactly one shorthand: nothing else was smuggled in.
    expect(cmd?.options.filter((o) => o.short !== undefined && o.short !== '-w')).toHaveLength(0);
  });

  it('takes a value for --principle-id but is not itself mandatory (the handler validates it)', () => {
    const cmd = findEffectiveness(freshProgram());
    const opt = cmd?.options.find((o) => o.long === '--principle-id');
    // `<id>` (not `[id]`): the option always carries a value, never acts as a boolean flag.
    expect(opt?.required).toBe(true);
    expect(opt?.optional).toBe(false);
    expect(opt?.variadic).toBe(false);
    // Not `.makeOptionMandatory()`: a commander-level error would print a
    // generic usage message, while the handler reports reason + nextAction (cli-6).
    expect(opt?.mandatory).toBe(false);
  });

  it('does NOT register --dry-run or --confirm (read-only command, cli-4 N/A)', () => {
    const cmd = findEffectiveness(freshProgram());
    expect(cmd?.options.find((o) => o.long === '--dry-run')).toBeUndefined();
    expect(cmd?.options.find((o) => o.long === '--confirm')).toBeUndefined();
  });

  it('does NOT register --no-json (no accidental negation)', () => {
    const cmd = findEffectiveness(freshProgram());
    expect(cmd?.options.find((o) => o.long === '--no-json')).toBeUndefined();
  });

  it('does NOT inherit --days from the sibling stats command', () => {
    const cmd = findEffectiveness(freshProgram());
    expect(cmd?.options.find((o) => o.long === '--days')).toBeUndefined();
  });

  it('has no positional arguments (the principle id is always an explicit option)', () => {
    const cmd = findEffectiveness(freshProgram());
    expect(cmd?.registeredArguments ?? []).toHaveLength(0);
  });
});

describe('pd principles effectiveness — parser-level (program.parseAsync)', () => {
  it('parses --principle-id, -w and --json through the full command path', async () => {
    const program = freshProgram();
    const captured: CapturedAction = { opts: null };
    registerWithCapture(program, captured);

    await program.parseAsync(['node', 'pd', 'principles', 'effectiveness', '--principle-id', 'abc-123', '-w', '/tmp/ws', '--json']);

    expect(captured.opts).toEqual({ principleId: 'abc-123', workspace: '/tmp/ws', json: true });
  });

  it('accepts --json and --workspace in their long form', async () => {
    const program = freshProgram();
    const captured: CapturedAction = { opts: null };
    registerWithCapture(program, captured);

    await program.parseAsync(['node', 'pd', 'principles', 'effectiveness', '--principle-id', 'abc', '--workspace', '/tmp/ws2', '--json']);

    expect(captured.opts).toEqual({ principleId: 'abc', workspace: '/tmp/ws2', json: true });
  });

  it('defaults every option to undefined when none passed', async () => {
    const program = freshProgram();
    const captured: CapturedAction = { opts: null };
    registerWithCapture(program, captured);

    await program.parseAsync(['node', 'pd', 'principles', 'effectiveness']);

    expect(captured.opts).toEqual({});
  });

  it('rejects an unknown option at parse time (exitOverride surfaces the commander error)', async () => {
    const program = freshProgram();
    const captured: CapturedAction = { opts: null };
    const effectivenessCmd = registerWithCapture(program, captured);
    // Same posture as the other service-command tests: commander's error path
    // must neither print into the reporter nor call the real process.exit.
    effectivenessCmd.exitOverride();
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);

    await expect(
      program.parseAsync(['node', 'pd', 'principles', 'effectiveness', '--principle-id', 'abc', '--days', '7']),
    ).rejects.toMatchObject({ code: 'commander.unknownOption' });

    expect(errSpy.mock.calls.map((c) => String(c[0])).join('')).toContain("unknown option '--days'");
    expect(exitSpy).not.toHaveBeenCalled();
    // cli-2: parsing stopped at the bad flag; the action never ran.
    expect(captured.opts).toBeNull();
  });

  it('the real registered action handles a missing --principle-id itself: exit 1, structured stderr, no throw (cli-2 / cli-6)', async () => {
    const program = freshProgram();
    // The real registration with its real action — nothing is captured or replaced here.
    registerPrinciplesCommand(program);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await program.parseAsync(['node', 'pd', 'principles', 'effectiveness', '--json']);

      expect(process.exitCode).toBe(1);
      expect(logSpy).not.toHaveBeenCalled();
      const stderr = errSpy.mock.calls.map((c) => String(c[0])).join('');
      // rc-1/rc-2: narrow the captured envelope through runtime guards before touching fields.
      const parsed: unknown = JSON.parse(stderr);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Expected a JSON error envelope on stderr but got: ${typeof parsed}`);
      }
      const error: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(parsed)) error[key] = value;
      expect(error).toEqual({
        ok: false,
        reason: 'principle_id_required',
        message: expect.any(String),
        nextAction: expect.any(String),
      });
    } finally {
      process.exitCode = originalExitCode;
    }
  });
});
