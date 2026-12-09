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
import { identifyRecoveryControl, renderPdRecoveryCommand } from '../bash-risk.js';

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
  // RulePolicy audit R1: the reason as the text of a .txt file under .principles/modes/
  { long: '--reason-file', required: false },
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

// ── installer shims of both kinds (RulePolicy audit R1) ────────────────────────

/** An installer-owned shim and how the shells that run it must be told to run it. */
interface Shim { readonly path: string; readonly kind: 'posix' | 'windows'; readonly invocation: string }

const directoryArb = fc.array(fc.stringMatching(/^[a-z][a-z0-9 ]{0,6}[a-z0-9]$/), { minLength: 1, maxLength: 3 });
/** `/opt/…/pd`: a path with a space is one word only inside double quotes. */
const posixShimArb: fc.Arbitrary<Shim> = directoryArb.map((directories) => {
  const path = `/${directories.join('/')}/pd`;
  return { path, kind: 'posix', invocation: path.includes(' ') ? `"${path}"` : path };
});
/** `C:\…\pd.cmd` or `D:/…/pd.cmd`: PowerShell needs the call operator for a path with a space. */
const windowsShimArb: fc.Arbitrary<Shim> = fc.tuple(fc.constantFrom('C:', 'D:'), directoryArb, fc.constantFrom('/', '\\')).map(([drive, directories, separator]) => {
  const path = `${drive}${separator}${directories.join(separator)}${separator}pd.cmd`;
  return { path, kind: 'windows', invocation: path.includes(' ') ? `& "${path}"` : path };
});
const shimArb: fc.Arbitrary<Shim> = fc.oneof(posixShimArb, windowsShimArb);

/** A value PowerShell and cmd.exe pass through untouched, spaces and inert punctuation included (never a leading dash). */
const plainValueArb = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_ ./:,;=[\]{}'~*?#-]{0,14}$/);

interface WindowsLegalCommand { readonly subcommand: 'declare' | 'waive'; readonly text: string }

/**
 * A legal `mode <sub>` invocation written the way PowerShell reads it: bare words or whole
 * `"…"` values, never partial quoting (`--opt="x"`), never single quotes. `text` starts at `mode`.
 */
const windowsLegalCommandArb: fc.Arbitrary<WindowsLegalCommand> = subcommandArb.chain((subcommand) => {
  const specs = OPTIONS_BY_SUBCOMMAND[subcommand];
  return fc.record({
    chosen: fc.shuffledSubarray([...specs], { minLength: 0, maxLength: specs.length }),
    json: fc.boolean(),
  }).chain(({ chosen, json }) => fc.tuple(...chosen.map((option) => fc.record({
    option: fc.constant(option),
    useShort: fc.boolean(),
    equals: fc.boolean(),
    quoted: fc.boolean(),
    value: plainValueArb,
  }))).map((uses): WindowsLegalCommand => {
    const words = uses.map((use): string => {
      const name = use.useShort && use.option.short !== undefined ? use.option.short : use.option.long;
      const bare = /^[A-Za-z0-9_./:=+-]+$/.test(use.value);
      // An attached value cannot be quoted, and PowerShell reads `,` `;` `'` `[` `{` of a bare word as syntax.
      if (use.equals && name.startsWith('--') && bare) return `${name}=${use.value}`;
      return `${name} ${use.quoted || !bare ? `"${use.value}"` : use.value}`;
    });
    if (json) words.push('--json');
    return { subcommand, text: ['mode', subcommand, ...words].join(' ') };
  }));
});

/** Options for one subcommand, every registered one once, in any order, with plain values. */
const rendererInputArb: fc.Arbitrary<{ readonly subcommand: 'declare' | 'waive'; readonly options: readonly (readonly [string, string])[] }> = subcommandArb.chain((subcommand) => {
  const specs = OPTIONS_BY_SUBCOMMAND[subcommand];
  return fc.tuple(...specs.map((spec) => fc.record({ spec: fc.constant(spec), short: fc.boolean(), value: plainValueArb })))
    .map((uses) => ({
      subcommand,
      options: uses.map((use): readonly [string, string] => [use.short && use.spec.short !== undefined ? use.spec.short : use.spec.long, use.value]),
    }));
});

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
    fc.assert(fc.property(legalCommandArb, posixShimArb, posixShimArb, (legal, trusted, other) => {
      const rest = legal.text.replace(/^pd/, '');
      const expected = CAPABILITY[legal.subcommand];
      expect(identifyRecoveryControl(`${trusted.invocation}${rest}`, [trusted.path]), trusted.path).toBe(expected);
      expect(identifyRecoveryControl(`${trusted.invocation}${rest}`, [`${trusted.path}.x`, trusted.path]), trusted.path).toBe(expected);
      expect(identifyRecoveryControl(`${trusted.invocation}${rest}`), trusted.path).toBeUndefined();
      // a trusted path never lends its trust to the bare word
      expect(identifyRecoveryControl(`pd${rest}`, [trusted.path]), 'bare pd').toBeUndefined();
      if (other.path !== trusted.path) {
        expect(identifyRecoveryControl(`${other.invocation}${rest}`, [trusted.path]), `${other.path} vs ${trusted.path}`).toBeUndefined();
      }
      // a trusted path never widens the rest of the grammar
      expect(identifyRecoveryControl(`${trusted.invocation}${rest}; rm -rf x`, [trusted.path])).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7d: a Windows shim matches regardless of case and separator style, on every host', () => {
    const trustedArb = fc.constantFrom('C:\\Users\\Me\\.pd\\bin\\pd.exe', 'C:/Users/Me/.pd/bin/pd.cmd', 'D:\\Tools\\My Tools\\pd.exe');
    const alterArb = fc.constantFrom<(path: string) => string>(
      (path) => path.replace(/\\/g, '/'),
      (path) => path.toLowerCase(),
      (path) => path.toUpperCase(),
      (path) => path.replace(/\\/g, '/').toLowerCase(),
    );
    fc.assert(fc.property(windowsLegalCommandArb, trustedArb, alterArb, (legal, trusted, alter) => {
      const spelled = alter(trusted);
      const command = `${spelled.includes(' ') ? `& "${spelled}"` : spelled} ${legal.text}`;
      expect(identifyRecoveryControl(command, [trusted]), `${spelled} vs ${trusted}`).toBe(CAPABILITY[legal.subcommand]);
      // the same text is nobody's recovery control when the shim is not the one the host resolved
      expect(identifyRecoveryControl(command, [`${trusted}.bak`]), `${spelled} vs ${trusted}.bak`).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7e: the two activation surfaces are recovery controls only behind the trusted shim, and keep their own capability', () => {
    const idArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,12}$/);
    const workspaceArb = fc.constantFrom('', ' -w /w', ' --workspace /w', ' --workspace "/w with spaces"');
    fc.assert(fc.property(shimArb, shimArb, fc.record({ id: idArb, workspace: workspaceArb }), (shim, other, { id, workspace }) => {
      // Bare `pd` is found by the shell: it stays an ordinary command whatever the host trusts.
      expect(identifyRecoveryControl(`pd activation list --json${workspace}`, [shim.path]), 'bare pd').toBeUndefined();
      expect(identifyRecoveryControl(`pd activation deactivate --activation-id ${id}${workspace}`, [shim.path]), 'bare pd').toBeUndefined();
      expect(identifyRecoveryControl(`${shim.invocation} activation list --json${workspace}`), shim.path).toBeUndefined();
      expect(identifyRecoveryControl(`${shim.invocation} activation list --json${workspace}`, [shim.path]), shim.path).toBe('pd_status');
      expect(identifyRecoveryControl(`${shim.invocation} activation deactivate --activation-id ${id}${workspace}`, [shim.path]), shim.path).toBe('rulecode_deactivate');
      const spelledKey = (path: string): string => path.toLowerCase().replace(/\\/g, '/');
      if (spelledKey(other.path) !== spelledKey(shim.path)) {
        expect(identifyRecoveryControl(`${shim.invocation} activation list --json`, [other.path]), `${shim.path} vs ${other.path}`).toBeUndefined();
      }
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7f: a legal command written the way PowerShell reads it is recognised behind a Windows shim', () => {
    fc.assert(fc.property(windowsLegalCommandArb, windowsShimArb, (legal, shim) => {
      const command = `${shim.invocation} ${legal.text}`;
      expect(identifyRecoveryControl(command, [shim.path]), command).toBe(CAPABILITY[legal.subcommand]);
      expect(identifyRecoveryControl(command), command).toBeUndefined();
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7f: quoting only a POSIX shell understands is not read behind a Windows shim', () => {
    fc.assert(fc.property(legalCommandArb, windowsShimArb, (legal, shim) => {
      const rest = legal.text.replace(/^pd/, '');
      // single quotes, or a quote glued to an attached value: cmd.exe and PowerShell read both differently
      const posixOnlyQuoting = rest.includes("'") || /=["']/.test(rest);
      const command = `${shim.invocation} ${rest}`;
      expect(identifyRecoveryControl(command, [shim.path]), command).toBe(posixOnlyQuoting ? undefined : CAPABILITY[legal.subcommand]);
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7g: whatever the renderer prints is a recovery control for the shim it named, and for nobody else', () => {
    fc.assert(fc.property(rendererInputArb, shimArb, shimArb, (input, shim, other) => {
      const rendered = renderPdRecoveryCommand({ pdBin: shim.path, command: ['mode', input.subcommand], options: input.options });
      expect(rendered.ok, JSON.stringify(rendered)).toBe(true);
      if (!rendered.ok) return;
      expect(identifyRecoveryControl(rendered.command, [shim.path]), rendered.command).toBe(CAPABILITY[input.subcommand]);
      expect(identifyRecoveryControl(rendered.command), rendered.command).toBeUndefined();
      const spelledKey = (path: string): string => path.toLowerCase().replace(/\\/g, '/');
      if (spelledKey(other.path) !== spelledKey(shim.path)) {
        expect(identifyRecoveryControl(rendered.command, [other.path]), `${shim.path} vs ${other.path}`).toBeUndefined();
      }
    }), { numRuns: NUM_RUNS });
  });

  it('Property 7g: a value some shell would act on is never printed, whichever shim is named', () => {
    /** Ends the quote, expands, or is a control character: no shell leaves these alone inside double quotes. */
    const posixForbidden = ['`', '$', '"', '\n', '\t', '\u0000', '\u007f'];
    /** cmd.exe and PowerShell operators and separators. A POSIX shell leaves them alone inside double quotes; PowerShell drops the quotes. */
    const windowsForbidden = [...posixForbidden, '&', '|', '<', '>', '^', '(', ')', '@', '!', '%', '\u201c', '\u00a0', '\u3000'];
    const marked = fc.tuple(rendererInputArb, shimArb, fc.nat()).chain(([input, shim, pick]) => fc.tuple(
      fc.constantFrom(...windowsForbidden),
      fc.boolean(),
    ).map(([mark, atEnd]) => ({ input, shim, pick, mark, atEnd })));
    fc.assert(fc.property(marked, ({ input, shim, pick, mark, atEnd }) => {
      const options = input.options.map(([name, value], index): readonly [string, string] => (
        index === pick % input.options.length ? [name, atEnd ? `${value}${mark}` : `${value.slice(0, 2)}${mark}${value.slice(2)}`] : [name, value]
      ));
      const rendered = renderPdRecoveryCommand({ pdBin: shim.path, command: ['mode', input.subcommand], options });
      if (shim.kind === 'windows' || posixForbidden.includes(mark)) {
        expect(rendered.ok, `${shim.kind} shim must not print ${JSON.stringify(mark)}`).toBe(false);
      } else {
        // inside double quotes a POSIX shell leaves a cmd.exe operator alone
        expect(rendered.ok, rendered.ok ? '' : `${shim.path}: ${rendered.argument}`).toBe(true);
      }
    }), { numRuns: NUM_RUNS });
  });
});
