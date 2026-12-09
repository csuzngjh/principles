/**
 * SPEC-RULECODE-HOST-PROMOTION-001 review finding 1 (P1): the core recovery
 * -control registry (`RECOVERY_CONTROL_SURFACES`) is the readiness authority
 * for which out-of-band recovery entries are REAL. This contract test pins
 * that authority to the actual pd CLI: the registry's `cli` entries must
 * parse against the REAL built Commander tree, and the fabricated command
 * this review found (`pd activation emergency-pause`) must keep failing as
 * unregistered. Every spawn uses a static literal argv (see the call sites);
 * lockstep with the registry is enforced by the string-equality assertions,
 * so a registry edit without a real registration fails this test.
 *
 * Mirrors cli-command-tree.test.ts's built-binary pattern (cli-7: real
 * registration surface, not handler internals).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { getBuiltPdCliPath } from '../helpers/pd-cli-path.js';
import { RECOVERY_CONTROL_SURFACES } from '@principles/core/runtime';

function runPdHelp(args: string[]): string | null {
  try {
    return execFileSync('node', [getBuiltPdCliPath(), ...args], {
      encoding: 'utf8',
      cwd: process.cwd(),
    });
  } catch {
    // Non-zero exit (unknown command chain / unknown option) ⇒ unregistered.
    return null;
  }
}

describe('recovery-control registry ↔ real pd command registration (SPEC R1)', () => {
  const registryCommand = (capabilityId: string): string | undefined =>
    RECOVERY_CONTROL_SURFACES.find(surface => surface.capabilityId === capabilityId)?.cliCommand;

  it('pd_status: `pd activation list` is registered, and the registry names exactly that command', () => {
    expect(runPdHelp(['activation', 'list', '--help'])).not.toBeNull();
    expect(registryCommand('pd_status')).toBe('pd activation list --json');
  });

  it('rulecode_deactivate: `pd activation deactivate --activation-id` is registered, and the registry names exactly that command', () => {
    expect(runPdHelp(['activation', 'deactivate', '--activation-id', 'recovery-probe', '--help'])).not.toBeNull();
    expect(registryCommand('rulecode_deactivate')).toBe('pd activation deactivate --activation-id recovery-probe');
  });

  it('mode_declare / mode_waive: the registered `pd mode` commands accept exactly the options the host marker recognises', () => {
    // The host recogniser (core recovery-command.ts) allows these options and no others; a drift in either
    // direction would either leave a legal invocation unmarked or mark one the CLI rejects.
    // `--reason-file` (RulePolicy audit R1, PRI-1342): the reason travels in a file under
    // .principles/modes/, so the command line never carries text a shell could act on.
    const recognised = {
      declare: ['--workspace', '-w', '--project', '--session', '--file', '--host', '--json'],
      waive: ['--workspace', '-w', '--project', '--session', '--rule', '--reason', '--reason-file', '--host', '--lang', '--json'],
    };
    for (const [subcommand, options] of Object.entries(recognised)) {
      const help = runPdHelp(['mode', subcommand, '--help']);
      expect(help, `pd mode ${subcommand} --help`).not.toBeNull();
      const listed = [...(help ?? '').matchAll(/^\s+(?:(-\w), )?(--[a-z-]+)(?=\s)/gm)]
        .flatMap(match => [match[1], match[2]])
        .filter((option): option is string => option !== undefined && option !== '--help' && option !== '-h');
      expect(listed.sort(), `pd mode ${subcommand} options`).toEqual([...options].sort());
    }
    expect(registryCommand('mode_declare')).toBe('pd mode declare --workspace w --project p --session s --file .principles/modes/probe.json');
    expect(registryCommand('mode_waive')).toBe('pd mode waive --workspace w --project p --session s --rule r --reason "probe reason long enough to pass"');
  });
  it('the fabricated pre-review command `pd activation emergency-pause` is NOT a registered recovery entry', () => {
    // No --help here: help would render the PARENT activation help and exit 0
    // even for an unknown subcommand. Bare invocation of an unregistered
    // subcommand exits non-zero (and there is nothing registered to execute).
    expect(runPdHelp(['activation', 'emergency-pause'])).toBeNull();
    expect(RECOVERY_CONTROL_SURFACES.some(surface => surface.cliCommand?.includes('emergency-pause'))).toBe(false);
  });

  it('console-channel capabilities declare no CLI command and no rule probe channel (their real surface is the Owner Console route)', () => {
    for (const surface of RECOVERY_CONTROL_SURFACES.filter(entry => entry.channel === 'console')) {
      expect(surface.cliCommand).toBeUndefined();
      expect(surface.consoleRoute).toMatch(/^\//);
    }
  });
});
