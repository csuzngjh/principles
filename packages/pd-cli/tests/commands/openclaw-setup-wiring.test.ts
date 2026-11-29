/**
 * CLI wiring for `pd openclaw setup` (cli-7: REAL Commander registration and
 * option passing). The command module is mocked at its specifier, so these
 * tests assert exactly what the REAL parser hands the handler — registration,
 * option names, boolean coercion, workspace value — without any ledger I/O.
 */
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPdProgram } from '../../src/program.js';

const handleOpenclawSetup = vi.fn(async () => {});

vi.mock('../../src/commands/openclaw-setup.js', () => ({
  handleOpenclawSetup: (...args: unknown[]) => (handleOpenclawSetup as (...a: unknown[]) => Promise<void>)(...args),
  OPENCLAW_INGESTION_DISCLOSURE_VERSION: 'oc-2026-11-29',
}));

let program: Command;

beforeEach(() => {
  handleOpenclawSetup.mockClear();
  process.exitCode = undefined;
  program = buildPdProgram();
  program.exitOverride();
  // buildPdProgram() returns the module-level singleton: commander KEEPS
  // parsed option values between parseAsync calls on one instance (the
  // established service-command posture — reset each option to its declared
  // default before every parse).
  const setup = program.commands.find((c) => c.name() === 'openclaw')?.commands.find((c) => c.name() === 'setup');
  for (const opt of setup?.options ?? []) {
    if (opt.long !== undefined) {
      setup?.setOptionValue(opt.long.replace(/^--/, '').replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase()), opt.defaultValue);
    }
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function run(argv: string[]): Promise<void> {
  // from:'user' — the argv contains NO program name; the first token is the
  // subcommand (the established service-command test posture).
  await program.parseAsync(argv, { from: 'user' });
}

function findCommand(parent: Command, name: string): Command {
  const found = parent.commands.find((cmd) => cmd.name() === name);
  expect(found, `${name} command must be registered`).toBeDefined();
  return found as Command;
}

describe('pd openclaw setup — registration + option passing (cli-7)', () => {
  it('is registered under the openclaw command group with the expected options', () => {
    const setup = findCommand(findCommand(program, 'openclaw'), 'setup');
    expect(setup.options.map((option) => option.long)).toEqual(expect.arrayContaining([
      '--workspace', '--accept', '--decline', '--show-disclosure', '--json',
    ]));
  });

  it('passes parsed boolean flags and the workspace value to the handler', async () => {
    await run(['openclaw', 'setup', '--accept', '--json', '-w', '/tmp/target-ws']);
    expect(handleOpenclawSetup).toHaveBeenCalledTimes(1);
    expect(handleOpenclawSetup).toHaveBeenCalledWith({
      workspace: '/tmp/target-ws',
      json: true,
      accept: true,
      decline: false,
      showDisclosure: false,
    });
  });

  it('defaults every decision flag to false when none is passed', async () => {
    await run(['openclaw', 'setup']);
    expect(handleOpenclawSetup).toHaveBeenCalledWith({
      workspace: undefined,
      json: false,
      accept: false,
      decline: false,
      showDisclosure: false,
    });
  });

  it('passes --decline and --show-disclosure through as booleans', async () => {
    await run(['openclaw', 'setup', '--decline', '--show-disclosure', '--json']);
    expect(handleOpenclawSetup).toHaveBeenCalledWith({
      workspace: undefined,
      json: true,
      accept: false,
      decline: true,
      showDisclosure: true,
    });
  });
});
