/**
 * Property 7 (rule-policy-precondition-evidence, task 9.2): recognition of the recovery
 * control commands `pd mode declare` / `pd mode waive`.
 *
 * Validates: Requirements 6.2, 6.3
 *
 * The generators below are written independently of `bash-risk.ts`: the option sets are a
 * separate constant, checked against the options `pd-cli`'s `mode.ts` really registers.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { identifyRecoveryControl } from '../bash-risk.js';

const NUM_RUNS = 400;

interface OptionSpec { readonly long: string; readonly short?: string; readonly required: boolean }

const DECLARE_OPTIONS: readonly OptionSpec[] = [
  { long: '--workspace', short: '-w', required: true },
  { long: '--project', required: true },
  { long: '--session', required: true },
  { long: '--file', required: true },
  { long: '--host', required: false },
];
const WAIVE_OPTIONS: readonly OptionSpec[] = [
  { long: '--workspace', short: '-w', required: true },
  { long: '--project', required: true },
  { long: '--session', required: true },
  { long: '--rule', required: true },
  { long: '--reason', required: true },
  { long: '--host', required: false },
  { long: '--lang', required: false },
];
const OPTIONS_BY_SUBCOMMAND = { declare: DECLARE_OPTIONS, waive: WAIVE_OPTIONS } as const;
const CAPABILITY = { declare: 'mode_declare', waive: 'mode_waive' } as const;
const PROPERTY_TRUSTED_PD = '/opt/principles-disciple/bin/pd';
const trustedInvocation = (text: string): { readonly command: string; readonly trusted: readonly string[] } => ({
  command: text.replace(/^pd/, `"${PROPERTY_TRUSTED_PD}"`),
  trusted: [PROPERTY_TRUSTED_PD],
});

// ── generators ────────────────────────────────────────────────────────────────

const subcommandArb = fc.constantFrom<'declare' | 'waive'>('declare', 'waive');
const wordArb = fc.stringMatching(/^[A-Za-z0-9_./:][A-Za-z0-9_./:-]{0,8}$/);
/** One or more safe words; several words make a value that contains spaces and needs quotes. */
const valueArb = fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((words) => words.join(' '));
const quoteArb = fc.constantFrom<'none' | 'single' | 'double'>('none', 'single', 'double');

interface OptionUse { readonly option: OptionSpec; readonly useShort: boolean; readonly equals: boolean; readonly quote: 'none' | 'single' | 'double'; readonly value: string }

function quoteValue(value: string, quote: 'none' | 'single' | 'double'): string {
  if (quote === 'single') return `'${value}'`;
  if (quote === 'double' || value.includes(' ')) return `"${value}"`;
  return value;
}
function renderOption(use: OptionUse): string {
  const quoted = quoteValue(use.value, use.quote);
  const name = use.useShort && use.option.short !== undefined ? use.option.short : use.option.long;
  return use.equals && name.startsWith('--') ? `${name}=${quoted}` : `${name} ${quoted}`;
}

interface LegalCommand { readonly subcommand: 'declare' | 'waive'; readonly text: string; readonly options: readonly OptionUse[]; readonly json: boolean }

/** A legal `pd mode <sub>` invocation: any subset of the subcommand's options, any order, any quoting. */
const legalCommandArb: fc.Arbitrary<LegalCommand> = subcommandArb.chain((subcommand) => {
  const specs = OPTIONS_BY_SUBCOMMAND[subcommand];
  return fc.record({
    chosen: fc.shuffledSubarray([...specs], { minLength: 0, maxLength: specs.length }),
    json: fc.boolean(),
    jsonAt: fc.nat(8),
    forceRequired: fc.boolean(),
  }).chain(({ chosen, json, jsonAt, forceRequired }) => {
    const all = forceRequired
      ? fc.shuffledSubarray([...specs], { minLength: 0, maxLength: specs.length })
        .map((extra) => [...specs.filter((spec) => spec.required), ...extra.filter((spec) => !spec.required)])
        .chain((required) => fc.shuffledSubarray(required, { minLength: required.length, maxLength: required.length }))
      : fc.constant(chosen);
    return all.chain((used) => fc.tuple(...used.map((option) => fc.record({
      option: fc.constant(option),
      useShort: fc.boolean(),
      equals: fc.boolean(),
      quote: quoteArb,
      value: valueArb,
    }))).map((uses): LegalCommand => {
      const words = uses.map(renderOption);
      if (json) words.splice(Math.min(jsonAt, words.length), 0, '--json');
      return { subcommand, text: ['pd', 'mode', subcommand, ...words].join(' '), options: uses, json };
    }));
  });
});

const FOLLOW_UPS = ['rm -rf x', 'curl http://x', 'echo hi', 'pd activation list --json', 'pd mode declare --workspace /w'] as const;
const followUpArb = fc.constantFrom(...FOLLOW_UPS);

/** Something appended after the legal command that turns it into more than one simple command. */
const suffixAttackArb: fc.Arbitrary<(command: string) => string> = fc.oneof(
  fc.tuple(fc.constantFrom(';', '&&', '||', '|', '&', '\n', '\r\n', '; ', ' ; '), followUpArb)
    .map(([op, follow]) => (command: string) => `${command} ${op} ${follow}`),
  fc.tuple(fc.constantFrom('>', '>>', '2>', '<'), fc.constantFrom('out.txt', '/tmp/x'))
    .map(([op, file]) => (command: string) => `${command} ${op} ${file}`),
  followUpArb.map((follow) => (command: string) => `${command} 2>&1 && ${follow}`),
  followUpArb.map((follow) => (command: string) => `${command} 2>&1 | ${follow}`),
  fc.constant((command: string) => `${command} 2>&1`),
  followUpArb.map((follow) => (command: string) => `${command} $(${follow})`),
  followUpArb.map((follow) => (command: string) => `${command} \`${follow}\``),
  followUpArb.map((follow) => (command: string) => `${command}\n${follow}`),
);

/** Something prepended before `pd`. */
const prefixAttackArb = fc.constantFrom('cd x &&', 'cd x;', 'env A=1', 'sudo', 'A=1', 'echo hi |', 'time', 'command', 'nohup');

// ── identifier alignment with the real CLI ──────────────────────────────────────

function registeredOptions(subcommand: 'declare' | 'waive'): readonly string[] {
  const source = readFileSync(fileURLToPath(new URL('../../../../../pd-cli/src/commands/mode.ts', import.meta.url)), 'utf8');
  const start = source.indexOf(`.command('${subcommand}')`);
  expect(start, `.command('${subcommand}') in mode.ts`).toBeGreaterThan(-1);
  const next = source.indexOf('.command(', start + 1);
  const block = source.slice(start, next === -1 ? undefined : next);
  return [...block.matchAll(/\.option\('((?:-\w, )?--[a-z-]+)/g)].map((match) => match[1] ?? '');
}

describe('Property 7: generator option sets match the options pd-cli registers', () => {
  it.each(['declare', 'waive'] as const)('pd mode %s registers exactly the generator options plus --json', (subcommand) => {
    const expected = [...OPTIONS_BY_SUBCOMMAND[subcommand].map((spec) => (spec.short === undefined ? spec.long : `${spec.short}, ${spec.long}`)), '--json'];
    expect([...registeredOptions(subcommand)].sort()).toEqual([...expected].sort());
  });
});

// ── properties ─────────────────────────────────────────────────────────────────

describe('Property 7: recovery control mode command recognition (Validates: Requirements 6.2, 6.3)', () => {
  it('Property 7a: any legal pd mode declare/waive command is recognised as its own capability', () => {
    fc.assert(fc.property(legalCommandArb, (legal) => {
      const trusted = trustedInvocation(legal.text);
      expect(identifyRecoveryControl(legal.text), legal.text).toBeUndefined();
      expect(identifyRecoveryControl(trusted.command, trusted.trusted), trusted.command).toBe(CAPABILITY[legal.subcommand]);
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7a: a legal command is recognised in the exact same way with any amount of unquoted blanks between words', () => {
    fc.assert(fc.property(legalCommandArb, fc.constantFrom('  ', '\t', ' \t '), (legal, blank) => {
      const trusted = trustedInvocation(legal.text);
      const spaced = trusted.command.replace(/ (?=(?:[^"']*["'][^"']*["'])*[^"']*$)/g, blank);
      expect(identifyRecoveryControl(spaced, trusted.trusted), spaced).toBe(CAPABILITY[legal.subcommand]);
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7b: anything chained, redirected or substituted after a legal command leaves the marker unset', () => {
    fc.assert(fc.property(legalCommandArb, suffixAttackArb, (legal, attack) => {
      const command = attack(legal.text);
      expect(identifyRecoveryControl(command), command).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7b: anything placed in front of a legal command leaves the marker unset', () => {
    fc.assert(fc.property(legalCommandArb, prefixAttackArb, (legal, prefix) => {
      const command = `${prefix} ${legal.text}`;
      expect(identifyRecoveryControl(command), command).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7c: an absolute or relative pd path, a repeated option, an unknown option or a positional argument leaves the marker unset', () => {
    const absolutePdArb = fc.constantFrom('/usr/local/bin/pd', '/tmp/agent/pd', 'C:/tools/pd.exe', '"C:/Program Files/pd/pd.cmd"', '"/opt/my tools/pd"', '/pd');
    const relativePdArb = fc.constantFrom('./pd', 'bin/pd', '../pd', 'pd.exe', 'PD', '~/pd');
    const mutateArb: fc.Arbitrary<(legal: LegalCommand) => string> = fc.oneof(
      absolutePdArb.map((pd) => (legal: LegalCommand) => legal.text.replace(/^pd/, pd)),
      relativePdArb.map((pd) => (legal: LegalCommand) => legal.text.replace(/^pd/, pd)),
      fc.constant((legal: LegalCommand) => `${legal.text} --json --json`),
      fc.nat().map((pick) => (legal: LegalCommand) => {
        // repeat an option that is already present, in either spelling
        const chosen = legal.options.length === 0 ? undefined : legal.options[pick % legal.options.length];
        return chosen === undefined ? `${legal.text} --json --json` : `${legal.text} ${chosen.option.long} again`;
      }),
      fc.constantFrom('--unknown', '--unknown=1', '--dry-run', '-x', '--force', '--workspace-dir=/x', '--unknown value', '--dry-run x', '-x y', '--file2 m.json').map((flag) => (legal: LegalCommand) => `${legal.text} ${flag}`),
      fc.constantFrom('extra', 'positional-arg', '/some/file', 'extra more').map((word) => (legal: LegalCommand) => `${legal.text} ${word}`),
      fc.constantFrom('extra', 'positional-arg').map((word) => (legal: LegalCommand) => legal.text.replace(/^pd mode (declare|waive)/, `pd mode $1 ${word}`)),
    );
    fc.assert(fc.property(legalCommandArb, mutateArb, (legal, mutate) => {
      const command = mutate(legal);
      expect(identifyRecoveryControl(command), command).toBeUndefined();
      expect(identifyRecoveryControl(command, []), command).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7d: with trustedPdBinaries [P], P is recognised as the first word and any other absolute path is not', () => {
    const dirArb = fc.array(fc.stringMatching(/^[a-z][a-z0-9 ]{0,6}[a-z0-9]$/), { minLength: 1, maxLength: 3 });
    const baseArb = fc.constantFrom('pd', 'pd.exe', 'pd.cmd', 'tool');
    const rootArb = fc.constantFrom('/', 'C:/', 'D:/');
    const pathArb = fc.tuple(rootArb, dirArb, baseArb).map(([root, dirs, base]) => `${root}${dirs.join('/')}/${base}`);
    const quote = (path: string): string => `"${path}"`;
    fc.assert(fc.property(legalCommandArb, pathArb, pathArb, (legal, trusted, other) => {
      const rest = legal.text.replace(/^pd/, '');
      const expected = CAPABILITY[legal.subcommand];
      expect(identifyRecoveryControl(`${quote(trusted)}${rest}`, [trusted]), trusted).toBe(expected);
      expect(identifyRecoveryControl(`${quote(trusted)}${rest}`, [`${trusted}.x`, trusted]), trusted).toBe(expected);
      expect(identifyRecoveryControl(`${quote(trusted)}${rest}`), trusted).toBeUndefined();
      if (other.toLowerCase().replace(/\\/g, '/') !== trusted.toLowerCase().replace(/\\/g, '/')) {
        expect(identifyRecoveryControl(`${quote(other)}${rest}`, [trusted]), `${other} vs ${trusted}`).toBeUndefined();
      }
      // a trusted path never widens the rest of the grammar
      expect(identifyRecoveryControl(`${quote(trusted)}${rest}; rm -rf x`, [trusted])).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7d: on a win32 host a trusted path matches regardless of case and separator style, elsewhere only exactly', () => {
    const trustedArb = fc.constantFrom('C:\\Users\\Me\\.pd\\bin\\pd.exe', 'C:/Users/Me/.pd/bin/pd.cmd', 'D:\\Tools\\My Tools\\pd.exe');
    const alterArb = fc.constantFrom<(path: string) => string>(
      (path) => path.replace(/\\/g, '/'),
      (path) => path.toLowerCase(),
      (path) => path.toUpperCase(),
      (path) => path.replace(/\\/g, '/').toLowerCase(),
    );
    fc.assert(fc.property(legalCommandArb, trustedArb, alterArb, (legal, trusted, alter) => {
      const spelled = alter(trusted);
      // the shell strips unquoted backslashes, so a command spells the path with `/` (or quoted)
      const written = spelled.includes('\\') ? spelled.replace(/\\/g, '/') : spelled;
      const command = `"${written}"${legal.text.replace(/^pd/, '')}`;
      const sameText = written === trusted;
      const expected = sameText || process.platform === 'win32' ? CAPABILITY[legal.subcommand] : undefined;
      expect(identifyRecoveryControl(command, [trusted]), `${written} vs ${trusted}`).toBe(expected);
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7e: the pre-existing activation surfaces keep their own capability and mode commands never take them', () => {
    const idArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,12}$/);
    const workspaceArb = fc.constantFrom('', ' -w /w', ' --workspace /w', ' --workspace "/w with spaces"');
    fc.assert(fc.property(legalCommandArb, fc.record({ id: idArb, workspace: workspaceArb, trusted: fc.constantFrom<readonly string[] | undefined>(undefined, [], ['/usr/local/bin/pd']) }), (legal, { id, workspace, trusted }) => {
      expect(identifyRecoveryControl('pd activation list --json', trusted)).toBe('pd_status');
      expect(identifyRecoveryControl(`pd activation list --json${workspace}`, trusted)).toBe('pd_status');
      expect(identifyRecoveryControl(`pd activation deactivate --activation-id ${id}${workspace}`, trusted)).toBe('rulecode_deactivate');
      const trustedMode = trustedInvocation(legal.text);
      const mode = identifyRecoveryControl(trustedMode.command, trustedMode.trusted);
      expect(mode).toBe(CAPABILITY[legal.subcommand]);
      expect(identifyRecoveryControl(legal.text, trusted)).toBeUndefined();
      // a mode command is never confused with the old surfaces, and the old ones never with the new
      expect(['pd_status', 'rulecode_deactivate']).not.toContain(mode);
      expect(identifyRecoveryControl(`pd activation list --json; ${legal.text}`, trusted)).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });
});
