/**
 * Task 9.1 (rule-policy-precondition-evidence, Requirement 6.1-6.3): the CLI recovery
 * control registry carries `mode_declare` and `mode_waive`, and the host-owned marker is
 * set only when the WHOLE command is one `pd mode declare|waive` invocation with that
 * command's own options. Anything chained after it, any expansion, any unknown option
 * leaves the marker unset.
 *
 * RulePolicy audit R1 (2026-12): every CLI recovery surface — the two `pd activation`
 * surfaces included — is recognised only behind the installer-owned absolute shim, and
 * the quoting grammar is chosen by the shim's own path kind. A Windows shim is never read
 * with POSIX rules: in PowerShell and cmd.exe a backslash does not escape a quote, so
 * `--reason "\"; <statement>; \""` is two statements there, not one quoted word.
 */
import { describe, expect, it } from 'vitest';
import { RECOVERY_CONTROL_SURFACES, SYNTHETIC_TRUSTED_PD_BINARY, syntheticTrustedPdProbeCommand } from '../../activation/recovery-control-surfaces.js';
import { verifyRecoveryProbeComposition } from '../../activation/recovery-composition.js';
import { buildToolSemanticRegistry } from '../tool-semantic-registry.js';
import { classifyCommandRisk, identifyRecoveryControl, renderPdRecoveryCommand } from '../bash-risk.js';
import { buildRuleHostAction } from '../rule-host-input-builder.js';

const DECLARE = 'pd mode declare --workspace /gov --project /proj --session s-1 --file .principles/modes/m.json';
const WAIVE = 'pd mode waive --workspace /gov --project /proj --session s-1 --rule rule-a --reason "this check does not apply here"';
const TRUSTED = '/opt/principles-disciple/bin/pd';
/** Installer shim as `path.resolve` spells it on Windows. */
const WIN = 'C:\\Users\\Me\\.pd\\runtime\\bin\\pd.cmd';
/** The same shim with forward slashes: accepted by PowerShell, and what a host types after "fixing" the hint. */
const WIN_FWD = 'D:/tools/pd.cmd';
/** A user profile with a space in its name is the common Windows case, not an exotic one. */
const WIN_SPACED = 'C:\\Program Files\\Principles Disciple\\.pd\\runtime\\bin\\pd.cmd';
const WIN_DECLARE = 'mode declare --workspace "D:\\gov dir\\.pd" --project "D:\\proj" --session s-1 --file ".principles/modes/m.json"';
const WIN_WAIVE = 'mode waive --workspace "D:\\gov dir\\.pd" --project "D:\\proj" --session s-1 --rule rule-a --reason "this check does not apply here"';

describe('recovery control registry: mode surfaces (Requirement 6.1)', () => {
  it('registers mode_declare and mode_waive as CLI surfaces with the design probes', () => {
    const declare = RECOVERY_CONTROL_SURFACES.find((surface) => surface.capabilityId === 'mode_declare');
    const waive = RECOVERY_CONTROL_SURFACES.find((surface) => surface.capabilityId === 'mode_waive');
    expect(declare).toMatchObject({ channel: 'cli', cliCommand: 'pd mode declare --workspace w --project p --session s --file .principles/modes/probe.json' });
    expect(waive).toMatchObject({ channel: 'cli', cliCommand: 'pd mode waive --workspace w --project p --session s --rule r --reason "probe reason long enough to pass"' });
  });

  it('every registered CLI probe is recognised as exactly its own capability, and only behind a trusted shim', () => {
    for (const surface of RECOVERY_CONTROL_SURFACES) {
      if (surface.channel !== 'cli' || surface.cliCommand === undefined) continue;
      // The registry spells the logical command with a bare `pd`: the argv0 slot, never proof of the installed binary.
      expect(identifyRecoveryControl(surface.cliCommand), surface.capabilityId).toBeUndefined();
      expect(identifyRecoveryControl(surface.cliCommand, [SYNTHETIC_TRUSTED_PD_BINARY]), surface.capabilityId).toBeUndefined();
      expect(syntheticTrustedPdProbeCommand(surface.cliCommand), surface.capabilityId).toBe(`${SYNTHETIC_TRUSTED_PD_BINARY}${surface.cliCommand.slice(2)}`);
      expect(identifyRecoveryControl(syntheticTrustedPdProbeCommand(surface.cliCommand), [SYNTHETIC_TRUSTED_PD_BINARY]), surface.capabilityId).toBe(surface.capabilityId);
    }
  });
});

describe('identifyRecoveryControl: legal pd mode variants (Requirement 6.2)', () => {
  it.each([
    [DECLARE, 'mode_declare'],
    [WAIVE, 'mode_waive'],
    ['pd mode declare -w /gov --project /proj --session s-1 --file m.json', 'mode_declare'],
    ['pd mode declare --workspace=/gov --project=/proj --session=s-1 --file=.principles/modes/m.json', 'mode_declare'],
    ['pd mode declare --file .principles/modes/m.json --session s-1 --project /proj --workspace /gov', 'mode_declare'],
    [`${DECLARE} --json`, 'mode_declare'],
    [`${DECLARE} --host codex --json`, 'mode_declare'],
    ['pd mode declare --workspace "/gov dir/with spaces" --project \'/proj dir\' --session "s-1" --file ".principles/modes/m.json"', 'mode_declare'],
    ['pd   mode\tdeclare --workspace /gov', 'mode_declare'],
    ['pd mode declare', 'mode_declare'],
    [`${WAIVE} --lang en --json`, 'mode_waive'],
    ['pd mode waive --reason="a; b | c && d (e) <f> > g" --rule r --session s --project /p -w /g', 'mode_waive'],
    ['pd mode waive --reason \'it costs $5 `x`\' --rule r', 'mode_waive'],
    ['pd mode waive --reason="-leading dash is fine in an attached value" --rule r', 'mode_waive'],
  ])('recognises the grammar only behind a trusted absolute pd path: %s', (command, expected) => {
    const trustedCommand = command.replace(/^pd/, `"${TRUSTED}"`);
    expect(identifyRecoveryControl(command)).toBeUndefined();
    expect(identifyRecoveryControl(trustedCommand, [TRUSTED])).toBe(expected);
    expect(buildRuleHostAction('Bash', { command }, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
    expect(classifyCommandRisk(command)).not.toBe('safe');
  });

  it('does not trust bare pd or a same-named Windows .cmd shim spelling', () => {
    expect(identifyRecoveryControl(DECLARE)).toBeUndefined();
    expect(identifyRecoveryControl('pd.cmd mode declare --workspace /gov --project /proj')).toBeUndefined();
    expect(identifyRecoveryControl('.\\pd.cmd mode declare --workspace /gov --project /proj')).toBeUndefined();
    expect(identifyRecoveryControl('./pd mode declare --workspace /gov --project /proj')).toBeUndefined();
  });

  it('recognises the two pre-existing activation surfaces only behind the trusted shim', () => {
    expect(identifyRecoveryControl('pd activation list --json')).toBeUndefined();
    expect(identifyRecoveryControl('pd activation deactivate --activation-id act_1 -w /w')).toBeUndefined();
    expect(identifyRecoveryControl(`${TRUSTED} activation list --json`, [TRUSTED])).toBe('pd_status');
    expect(identifyRecoveryControl(`${TRUSTED} activation deactivate --activation-id act_1 -w /w`, [TRUSTED])).toBe('rulecode_deactivate');
  });
});

describe('identifyRecoveryControl: an absolute pd path is trusted only when the caller lists it (Requirement 6.3)', () => {
  const REST = 'mode declare --workspace /gov --project /proj';
  const SPACED = '/opt/principles disciple/bin/pd';
  it.each([
    '/usr/local/bin/pd', 'C:/tools/pd.exe', '/home/me/.pd/runtime/pd.cmd', 'C:\\tools\\pd.exe', WIN,
  ])('does not recognise %s by default', (path) => {
    expect(identifyRecoveryControl(`${path} ${REST}`)).toBeUndefined();
    expect(identifyRecoveryControl(`"${path}" ${REST}`)).toBeUndefined();
    expect(identifyRecoveryControl(`${path} ${REST}`, [])).toBeUndefined();
  });
  it('recognises the listed path (quoted when it has spaces) and no other path', () => {
    expect(identifyRecoveryControl(`"${SPACED}" ${REST}`, [SPACED])).toBe('mode_declare');
    expect(identifyRecoveryControl(`'${SPACED}' mode waive --rule r`, [SPACED])).toBe('mode_waive');
    expect(identifyRecoveryControl(`"${SPACED}" ${REST}`, ['/opt/other/bin/pd'])).toBeUndefined();
    expect(identifyRecoveryControl(`/tmp/pd ${REST}`, [SPACED])).toBeUndefined();
  });
  it('a same-named fake pd script outside the trusted path is not recognised', () => {
    expect(identifyRecoveryControl(`/tmp/agent-made/pd ${REST}`, ['/usr/local/bin/pd'])).toBeUndefined();
    expect(identifyRecoveryControl(`/usr/local/bin/pd/../../../tmp/pd ${REST}`, ['/usr/local/bin/pd'])).toBeUndefined();
  });
  it('a trusted path never widens the rest of the grammar', () => {
    expect(identifyRecoveryControl(`/usr/local/bin/pd ${REST}; rm x`, ['/usr/local/bin/pd'])).toBeUndefined();
  });
  it('does not treat an escaped double quote as the end of a quoted recovery argument', () => {
    const trusted = '/usr/local/bin/pd';
    const attack = `${trusted} mode waive --workspace w --project p --session s --rule r --reason "a\\" '$(touch /tmp/pwned)"`;
    expect(identifyRecoveryControl(attack, [trusted])).toBeUndefined();
    const benign = `${trusted} mode waive --workspace w --project p --session s --rule r --reason "a\\" quoted but shell literal"`;
    expect(identifyRecoveryControl(benign, [trusted])).toBe('mode_waive');
  });

  it('bare pd remains untrusted even when a trusted absolute path is supplied', () => {
    expect(identifyRecoveryControl(`pd ${REST}`, ['/usr/local/bin/pd'])).toBeUndefined();
    expect(identifyRecoveryControl('pd activation list --json', ['/usr/local/bin/pd'])).toBeUndefined();
  });
});

describe('R1: a Windows shim is read with the quoting rules of the shells that run it', () => {
  it('recognises the bare backslash path the installer resolves (what PD prints in its own hints)', () => {
    expect(identifyRecoveryControl(`${WIN} ${WIN_DECLARE}`, [WIN])).toBe('mode_declare');
    expect(identifyRecoveryControl(`${WIN} ${WIN_WAIVE}`, [WIN])).toBe('mode_waive');
    expect(buildRuleHostAction('Bash', { command: `${WIN} ${WIN_DECLARE}` }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: [WIN] }).recoveryControl).toBe('mode_declare');
  });

  it('recognises the PowerShell call-operator form used when the profile path has spaces', () => {
    expect(identifyRecoveryControl(`& "${WIN_SPACED}" ${WIN_DECLARE}`, [WIN_SPACED])).toBe('mode_declare');
    expect(identifyRecoveryControl(`& "${WIN_SPACED}" ${WIN_WAIVE}`, [WIN_SPACED])).toBe('mode_waive');
    expect(buildRuleHostAction('Bash', { command: `& "${WIN_SPACED}" ${WIN_DECLARE}` }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: [WIN_SPACED] }).recoveryControl).toBe('mode_declare');
  });

  it('matches a Windows shim case-insensitively with either separator, as the file system does', () => {
    expect(identifyRecoveryControl(`c:/USERS/me/.pd/runtime/bin/PD.CMD ${WIN_DECLARE}`, [WIN])).toBe('mode_declare');
    expect(identifyRecoveryControl(`${WIN_FWD} mode waive --workspace D:/gov --project D:/proj --session s --rule r --reason "plain"`, [WIN_FWD])).toBe('mode_waive');
  });

  it('accepts the option grammar unchanged behind a Windows shim', () => {
    const base = `${WIN} mode declare --workspace D:/gov --project D:/proj --session s-1`;
    expect(identifyRecoveryControl(`${base} --file D:/proj/.principles/modes/m.json`, [WIN])).toBe('mode_declare');
    expect(identifyRecoveryControl(`${base} --file=.principles/modes/m.json --json --host codex`, [WIN])).toBe('mode_declare');
    expect(identifyRecoveryControl(`${WIN} mode waive --workspace=D:/gov --project=D:/proj --session=s --rule=r --reason=plain-text-reason`, [WIN])).toBe('mode_waive');
    expect(identifyRecoveryControl(`${base} --unknown`, [WIN])).toBeUndefined();
    // Inert punctuation and any script's text pass through every Windows shell untouched. `$5` looks like a
    // price and reads as one in POSIX, but PowerShell expands `$5` even inside double quotes.
    const quoted = `${WIN} mode waive --workspace "D:\\gov dir" --project "D:\\proj" --session "s 1" --rule "rule a"`;
    expect(identifyRecoveryControl(`${quoted} --reason "it isn't docs-only; is it?"`, [WIN])).toBe('mode_waive');
    expect(identifyRecoveryControl(`${quoted} --reason "it costs $5"`, [WIN])).toBeUndefined();
  });

  it.each<[string, string, readonly string[]]>([
    ['a quoted path without the call operator (PowerShell reads it as a string, not a command)', `"${WIN_SPACED}" ${WIN_DECLARE}`, [WIN_SPACED]],
    ['a bare path behind the call operator', `& ${WIN} ${WIN_DECLARE}`, [WIN]],
    ['a single-quoted path behind the call operator', `& '${WIN}' ${WIN_DECLARE}`, [WIN]],
    ['text glued to the quoted path', `& "${WIN}"mode declare --workspace D:/g`, [WIN]],
    ['a command chained after it', `${WIN} ${WIN_DECLARE} & Write-Output x`, [WIN]],
    ['a statement chained after it', `${WIN} ${WIN_DECLARE}; Write-Output x`, [WIN]],
    ['a second recovery command chained after it', `& "${WIN_SPACED}" ${WIN_DECLARE} & "${WIN_SPACED}" activation list --json`, [WIN_SPACED]],
    ['a redirect', `${WIN} ${WIN_DECLARE} > out.txt`, [WIN]],
    ['a newline followed by another command', `${WIN} ${WIN_DECLARE}\nWrite-Output x`, [WIN]],
    ['a value ending in a backslash (only a POSIX reading would call the quote escaped)', `${WIN} mode declare --workspace "D:\\gov\\" --project D:/p --session s --file m.json`, [WIN]],
    ['a parent-directory segment in the shim path', `C:\\Users\\Me\\.pd\\runtime\\bin\\..\\..\\pd.cmd ${WIN_DECLARE}`, ['C:\\Users\\Me\\.pd\\runtime\\bin\\..\\..\\pd.cmd']],
    ['another program with a similar name', `C:\\Users\\Me\\.pd\\runtime\\bin\\pd.cmd.bak ${WIN_DECLARE}`, [WIN]],
    ['a bare relative shim', `pd.cmd ${WIN_DECLARE}`, [WIN]],
    ['the activation id slot widened with a quote break', `${WIN_FWD} activation deactivate --activation-id "a\\"; Write-Output x; \\"" --json`, [WIN_FWD]],
    ['an empty trusted list', `${WIN} ${WIN_DECLARE}`, []],
    ['a trusted list naming another shim', `${WIN} ${WIN_DECLARE}`, [TRUSTED]],
  ])('does not recognise %s', (_label, command, trusted) => {
    expect(identifyRecoveryControl(command, trusted)).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: trusted }).recoveryControl).toBeUndefined();
  });
});

describe('R1: a backslash does not escape a quote for a Windows shim', () => {
  const REST = 'mode waive --workspace D:/gov --project D:/proj --session s-1 --rule rule-a';
  /** POSIX reading: one quoted reason. PowerShell / cmd.exe reading: the reason, then `Set-Content`, then an empty string. */
  const quoteBreak = (shim: string): string => `${shim} ${REST} --reason "\\"; Set-Content -Path C:/tmp/PWNED -Value x; \\""`;

  it.each([[WIN_FWD], [WIN], [WIN_SPACED]] as const)('refuses the quote-break payload behind %s', (shim) => {
    const bare = quoteBreak(shim);
    expect(identifyRecoveryControl(bare, [shim])).toBeUndefined();
    expect(identifyRecoveryControl(`& "${shim}" ${REST} --reason "\\"; Set-Content -Path C:/tmp/PWNED -Value x; \\""`, [shim])).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command: bare }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: [shim] }).recoveryControl).toBeUndefined();
  });

  it('refuses the quote break in an attached value and in the workspace option too', () => {
    expect(identifyRecoveryControl(`${WIN_FWD} ${REST} --reason="a\\"; Write-Output x; \\""`, [WIN_FWD])).toBeUndefined();
    expect(identifyRecoveryControl(`${WIN_FWD} mode declare --workspace "D:\\"; Write-Output x; \\"" --project D:/p --session s --file m.json`, [WIN_FWD])).toBeUndefined();
  });

  /**
   * Each refusal was measured on PowerShell 5.1 and 7.6 with a `.cmd` shim shaped like the
   * installed one (`node "<entry>" %*`): the marked ones ran a second command.
   */
  it.each([
    ['cmd.exe does not treat single quotes as quotes, so `&` inside them starts a second command (ran)', `--reason 'a&set>X'`],
    ['PowerShell drops the quotes of an argument without a space, so cmd.exe acts on `&` inside double quotes (ran)', `--reason "a&set>X"`],
    ['… on a pipe (ran)', `--reason "a|set>X"`],
    ['… on a redirect (ran)', `--reason "a>set>X"`],
    ['… on a caret (ran)', `--reason "a^&set>X"`],
    ['… on an at-sign (ran)', `--reason "@set>X"`],
    ['… in an attached value (ran)', `--reason="a&set>X"`],
    ['PowerShell 5.1 does not re-quote around a no-break space, so `&` after one still runs (ran)', `--reason "a\u00a0&set>X"`],
    ['PowerShell 5.1 does not re-quote around an ideographic space either (ran)', `--reason "a\u3000&set>X"`],
    ['cmd.exe expands %VAR% inside double quotes: the shim line is parsed once more', '--reason "%COMSPEC%"'],
    ['PowerShell splats @name into the argument list', '--reason @args'],
    ['PowerShell evaluates a parenthesised argument before passing it', '--reason (Write-Output x)'],
    ['PowerShell expands $() inside double quotes', '--reason "$(Write-Output x)"'],
    ['PowerShell stop-parsing token', '--% --reason x'],
    ['PowerShell backtick escape', '--reason "a`"b"'],
    ['an exclamation mark, which cmd.exe expands when delayed expansion is on', '--reason "a!PATH!b"'],
    ['PowerShell reads a curly double quote as a quote too', '--reason "a“b"'],
    ['a bare comma, which PowerShell reads as an array', '--reason a,b'],
    ['a bare semicolon, which PowerShell reads as a statement separator', '--reason a;b'],
    ['a bare apostrophe pair, which PowerShell reads as a quoted string', "--reason 'plain reason'"],
  ])('refuses a value that a Windows shell would act on: %s', (_label, value) => {
    expect(identifyRecoveryControl(`${WIN_FWD} ${REST} ${value}`, [WIN_FWD])).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command: `${WIN_FWD} ${REST} ${value}` }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: [WIN_FWD] }).recoveryControl).toBeUndefined();
  });

  it('still accepts text that every Windows shell passes through untouched', () => {
    expect(identifyRecoveryControl(`${WIN_FWD} ${REST} --reason "it isn't docs-only; it's documentation, so nothing can break?"`, [WIN_FWD])).toBe('mode_waive');
    expect(identifyRecoveryControl(`${WIN_FWD} ${REST} --reason "需要先调研，再提交。"`, [WIN_FWD])).toBe('mode_waive');
    expect(identifyRecoveryControl(`${WIN_FWD} ${REST} --reason=需要先调研`, [WIN_FWD])).toBe('mode_waive');
  });

  it('keeps the POSIX reading for a POSIX shim: an escaped quote inside double quotes is a literal quote', () => {
    expect(identifyRecoveryControl(`${TRUSTED} ${REST} --reason "a\\" quoted but shell literal"`, [TRUSTED])).toBe('mode_waive');
    expect(identifyRecoveryControl(`${TRUSTED} ${REST} --reason 'it costs $5 and says "hi"'`, [TRUSTED])).toBe('mode_waive');
  });
});

/**
 * Which characters an inline `--reason` may carry, so that a rule does not block a waiver
 * an agent writes by hand — and that a waiver with ordinary punctuation stays possible.
 * Behind a POSIX shim everything below is literal inside double quotes. Behind a Windows
 * shim the text leaves PowerShell's quotes (an argument without a space is handed to the
 * `.cmd` shim unquoted) and cmd.exe re-reads it, so only plain text and inert punctuation
 * stay on the command line; anything else goes into a file (`--reason-file`).
 */
describe('R1: the characters an inline waiver reason may carry', () => {
  const REST = 'mode waive --workspace D:/gov --project D:/proj --session s-1 --rule rule-a';
  const WINDOWS_SHIMS: readonly string[] = [WIN, WIN_FWD, WIN_SPACED];
  const invocation = (shim: string): string => (shim.includes(' ') ? `& "${shim}"` : shim);
  const inline = (shim: string, reason: string): string => `${invocation(shim)} ${REST} --reason "${reason}"`;
  /** `[label, may it stay on a Windows command line, reason]` */
  const REASONS: readonly (readonly [string, boolean, string])[] = [
    ['a long Chinese sentence with commas, a period and enumeration commas', true,
      '这次改动只更新了 README 和 docs 目录下的说明文档，没有触碰任何源码、测试或构建脚本，因此这条规则不适用于本次操作。'],
    ['the same sentence quoting the rule with Chinese curly double quotes', false,
      '这次改动只更新了说明文档，没有触碰任何源码、测试或构建脚本，因此“提交前先验证”这条规则不适用于本次操作。'],
    ['an English sentence with apostrophes and a colon', true,
      "It isn't a behavior change: only the rule's docs, README and docs/, changed, so this rule doesn't apply here."],
    ['an English sentence with apostrophes, a colon and parentheses', false,
      "It isn't a behavior change: only the rule's docs (README and docs/) changed, so this rule doesn't apply here."],
    ['a reason naming files by absolute path', true,
      'Only D:\\docs\\guide.md and its mirror at /srv/docs/guide.md changed, nothing under src.'],
    ['a reason naming a file under a path with spaces', true,
      'Only the file at D:\\My Projects\\app\\docs\\guide.md changed, so the verify step is not needed here.'],
    ['a sentence with an ellipsis, a dash and full-width punctuation', true,
      '只改了说明文档……也就是说，源码、测试、构建脚本都没有变化（因此不需要先验证）。'],
  ];

  it.each(REASONS)('a POSIX shell keeps %s literal: recognised behind a POSIX shim', (_label, _inline, reason) => {
    expect(identifyRecoveryControl(inline(TRUSTED, reason), [TRUSTED]), reason).toBe('mode_waive');
  });

  it.each(REASONS)('%s: recognised inline behind a Windows shim → %s', (label, staysInline, reason) => {
    void label;
    for (const shim of WINDOWS_SHIMS) {
      expect(identifyRecoveryControl(inline(shim, reason), [shim]), `${shim}: ${reason}`).toBe(staysInline ? 'mode_waive' : undefined);
    }
  });

  it.each(WINDOWS_SHIMS)('any text at all is a waiver behind %s once the reason travels in a file', (shim) => {
    for (const [, , reason] of REASONS) {
      expect(reason.length).toBeGreaterThanOrEqual(20);
      // What the file says is pd's to validate; the command line only names the file.
      expect(identifyRecoveryControl(`${invocation(shim)} ${REST} --reason-file ".principles/modes/waive-rule-a-s-1.txt"`, [shim])).toBe('mode_waive');
    }
  });

  /** One character at a time, each inside an otherwise plain reason. */
  const WITH = (character: string): string => `plain text reason with ${character} in the middle of it`;
  it('on a Windows shim a quoted value may carry exactly plain text and inert punctuation', () => {
    const inert = "_ . \\ / : = + - , ; ' [ ] { } ~ * ? # 中文，。、（）！？：；「」《》…—";
    for (const character of inert.replace(/ /g, '')) {
      expect(identifyRecoveryControl(inline(WIN_FWD, WITH(character)), [WIN_FWD]), JSON.stringify(character)).toBe('mode_waive');
    }
    expect(identifyRecoveryControl(inline(WIN_FWD, WITH(' ')), [WIN_FWD]), 'space').toBe('mode_waive');
  });

  it('on a Windows shim a quoted value never carries a character a shell would act on', () => {
    const acting = '"`$%&|<>^()@!\u201c\u201d\u2018\u2019\u00a0\u3000\u200b\u2028\u0001\u007f';
    for (const character of acting) {
      expect(identifyRecoveryControl(inline(WIN_FWD, WITH(character)), [WIN_FWD]), `U+${character.codePointAt(0)?.toString(16)}`).toBeUndefined();
    }
    expect(identifyRecoveryControl(inline(WIN_FWD, 'a reason the quote of which cannot close\\'), [WIN_FWD]), 'trailing backslash').toBeUndefined();
  });

  it('a bare (unquoted) value on a Windows shim is plain text only, with no space and no punctuation', () => {
    expect(identifyRecoveryControl(`${WIN_FWD} ${REST} --reason plain-text-reason`, [WIN_FWD])).toBe('mode_waive');
    for (const word of ['two words', "it's", 'a,b', 'a;b', 'a[b]', "a'b", 'a&b', 'a(b)']) {
      expect(identifyRecoveryControl(`${WIN_FWD} ${REST} --reason ${word}`, [WIN_FWD]), word).toBeUndefined();
    }
  });
});

describe('R1: the two pd activation surfaces follow the same trust rule as mode', () => {
  it('recognises status and deactivate behind the trusted shim, in either path kind', () => {
    expect(identifyRecoveryControl(`${TRUSTED} activation list --json`, [TRUSTED])).toBe('pd_status');
    expect(identifyRecoveryControl(`${TRUSTED} activation list --json -w /workspace/project`, [TRUSTED])).toBe('pd_status');
    expect(identifyRecoveryControl(`${TRUSTED} activation list --json --workspace "/workspace/project with spaces"`, [TRUSTED])).toBe('pd_status');
    expect(identifyRecoveryControl(`${TRUSTED} activation deactivate --activation-id recovery-probe`, [TRUSTED])).toBe('rulecode_deactivate');
    expect(identifyRecoveryControl(`${TRUSTED} activation deactivate --activation-id act_recovery.alternate:1 -w /w`, [TRUSTED])).toBe('rulecode_deactivate');
    expect(identifyRecoveryControl(`${WIN} activation list --json`, [WIN])).toBe('pd_status');
    expect(identifyRecoveryControl(`& "${WIN_SPACED}" activation deactivate --activation-id act_1 -w "D:\\work\\project"`, [WIN_SPACED])).toBe('rulecode_deactivate');
    expect(buildRuleHostAction('Bash', { command: `${WIN} activation list --json` }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: [WIN] }).recoveryControl).toBe('pd_status');
  });

  it.each([
    ['a bare pd', 'pd activation list --json', TRUSTED],
    ['a same-named pd.cmd in the working directory', 'pd.cmd activation list --json', WIN],
    ['a relative shim', '.\\pd.cmd activation list --json', WIN],
    ['another absolute path', '/tmp/pd activation list --json', TRUSTED],
    ['a path listed nowhere', `${WIN} activation list --json`, '/opt/other/bin/pd'],
    ['a command chained after it', `${TRUSTED} activation list --json; rm -rf x`, TRUSTED],
    ['a pipe', `${TRUSTED} activation list --json | sh`, TRUSTED],
    ['a redirect', `${TRUSTED} activation list --json > out`, TRUSTED],
    ['command substitution', `${TRUSTED} activation list $(touch x)`, TRUSTED],
    ['a variable', `${TRUSTED} activation list --workspace $HOME`, TRUSTED],
    ['a variable inside quotes', `${TRUSTED} activation list --workspace "$HOME"`, TRUSTED],
    ['an unknown option', `${TRUSTED} activation list --json --unknown`, TRUSTED],
    ['a positional argument', `${TRUSTED} activation list --json extra`, TRUSTED],
    ['a different subcommand', `${TRUSTED} activation promote --activation-id act_1`, TRUSTED],
    ['a repeated workspace', `${TRUSTED} activation list --json --workspace /a --workspace /b`, TRUSTED],
    ['an empty workspace', `${TRUSTED} activation list --json --workspace ""`, TRUSTED],
    ['a non-literal activation id', `${TRUSTED} activation deactivate --activation-id "$(id)"`, TRUSTED],
    ['a quote break in the activation id', `${WIN_FWD} activation deactivate --activation-id "a\\"; Write-Output x; \\""`, WIN_FWD],
    ['cmd.exe percent expansion', `${WIN_FWD} activation list --json --workspace "%COMSPEC%"`, WIN_FWD],
  ])('does not recognise %s', (_label, command, trusted) => {
    expect(identifyRecoveryControl(command, [trusted])).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command }, '/workspace', { canonicalKind: 'execute', trustedPdBinaries: [trusted] }).recoveryControl).toBeUndefined();
  });
});

describe('stock rules written before the mode surfaces existed', () => {
  const built = buildToolSemanticRegistry([{ rawToolName: 'Bash', canonicalKind: 'execute' }]);
  if (!built.ok) throw new Error(built.errors.join('; '));
  const toolSemantics = built.registry;
  const LEGACY_CODE = `function evaluate(input) {
    var action = input.action || {};
    if (action.recoveryControl === 'pd_status' || action.recoveryControl === 'rulecode_deactivate') {
      return { decision: 'allow', matched: false, reason: 'official recovery control' };
    }
    var gate = (input.context && input.context.facts && input.context.facts.designGate) || {};
    if (gate.resolution === 'approved' || gate.resolution === 'not_required') return { decision: 'allow', matched: false, reason: 'approved' };
    if (action.toolName === 'Bash') return { decision: 'block', matched: true, reason: 'no approval' };
    return { decision: 'allow', matched: false, reason: 'not a shell call' };
  }`;
  const CURRENT_CODE = LEGACY_CODE.replace(
    "action.recoveryControl === 'rulecode_deactivate'",
    "action.recoveryControl === 'rulecode_deactivate' || action.recoveryControl === 'mode_declare' || action.recoveryControl === 'mode_waive'",
  );
  const cliSurfaces = RECOVERY_CONTROL_SURFACES.filter((surface) => surface.channel === 'cli' && surface.cliCommand !== undefined);
  // The invocation a host really makes: the registered command through the installer-owned shim.
  const trustedProbes = cliSurfaces.map((surface) => ({ probeId: surface.capabilityId, toolName: 'Bash', params: { command: syntheticTrustedPdProbeCommand(String(surface.cliCommand)) } }));
  const bareProbes = cliSurfaces.map((surface) => ({ probeId: surface.capabilityId, toolName: 'Bash', params: { command: String(surface.cliCommand) } }));

  it('the live legacy rule keeps allowing its own two controls but is named as the blocker of the mode controls', () => {
    const activationOnly = trustedProbes.filter((probe) => probe.probeId === 'pd_status' || probe.probeId === 'rulecode_deactivate');
    expect(verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'legacy-live', implementationCode: LEGACY_CODE }], probes: activationOnly, projectDir: '/workspace', toolSemantics })).toEqual({ ok: true });
    const result = verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'legacy-live', implementationCode: LEGACY_CODE }], probes: trustedProbes, projectDir: '/workspace', toolSemantics });
    expect(result).toMatchObject({ ok: false, blockerArtifactId: 'legacy-live' });
    expect(result.ok === false && ['mode_declare', 'mode_waive'].includes(result.probeId)).toBe(true);
  });

  it('a rule that honours every recovery control allows all four through the trusted shim', () => {
    expect(verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'current', implementationCode: CURRENT_CODE }], probes: trustedProbes, projectDir: '/workspace', toolSemantics })).toEqual({ ok: true });
  });

  it('a contract spells the registered LOGICAL command; composition replays it as the trusted invocation a host really runs', () => {
    expect(verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'current', implementationCode: CURRENT_CODE }], probes: bareProbes, projectDir: '/workspace', toolSemantics })).toEqual({ ok: true });
  });

  it('a rule that exempts only the bare registered text still blocks the real invocation, so composition names it', () => {
    const textMatch = `function evaluate(input) {
      var params = (input.action && input.action.paramsSummary) || {};
      if (params.command === 'pd activation list --json') return { decision: 'allow', matched: false, reason: 'official recovery control' };
      if (input.action.toolName === 'Bash') return { decision: 'block', matched: true, reason: 'no approval' };
      return { decision: 'allow', matched: false, reason: 'not a shell call' };
    }`;
    const result = verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'text-match', implementationCode: textMatch }], probes: bareProbes, projectDir: '/workspace', toolSemantics });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.probeId).toBe('pd_status');
  });
});

describe('R1: the renderer prints only what the recogniser accepts', () => {
  const SPACED = '/opt/principles disciple/bin/pd';
  const declare = (pdBin: string, options: Record<string, string> = {}): string => {
    const rendered = renderPdRecoveryCommand({
      pdBin,
      command: ['mode', 'declare'],
      options: Object.entries({ '--workspace': '/gov', '--project': '/proj', '--session': 's-1', '--file': '.principles/modes/m.json', ...options }),
    });
    if (!rendered.ok) throw new Error(`not rendered: ${rendered.reason} ${rendered.argument}`);
    return rendered.command;
  };
  const TAIL = 'mode declare --workspace "/gov" --project "/proj" --session "s-1" --file ".principles/modes/m.json"';

  it('prints the shim as written, quoted only when its path has a space, and every value in double quotes', () => {
    expect(declare(TRUSTED)).toBe(`${TRUSTED} ${TAIL}`);
    expect(declare(SPACED)).toBe(`"${SPACED}" ${TAIL}`);
    expect(declare(WIN)).toBe(`${WIN} ${TAIL}`);
    expect(declare(WIN_SPACED)).toBe(`& "${WIN_SPACED}" ${TAIL}`);
    // Windows paths are values like any other: a profile with a space stays one argument.
    expect(declare(WIN, { '--project': 'D:\\my projects\\app' })).toContain('--project "D:\\my projects\\app"');
  });

  const UNPRINTABLE: readonly { label: string; pdBin: string; options: Record<string, string>; reason: string }[] = [
    { label: 'a relative shim', pdBin: 'pd', options: {}, reason: 'pd_binary_unrenderable' },
    { label: 'a POSIX-style relative shim', pdBin: './pd', options: {}, reason: 'pd_binary_unrenderable' },
    { label: 'a Windows shim path cmd.exe would expand', pdBin: 'C:\\Users\\a%b\\.pd\\runtime\\bin\\pd.cmd', options: {}, reason: 'pd_binary_unrenderable' },
    { label: 'an empty value', pdBin: TRUSTED, options: { '--session': '' }, reason: 'argument_unrenderable' },
    { label: 'a value a tokenizer would read as the next option', pdBin: TRUSTED, options: { '--project': '-p' }, reason: 'argument_unrenderable' },
    { label: 'a value ending in a backslash', pdBin: WIN_FWD, options: { '--workspace': 'D:\\gov\\' }, reason: 'argument_unrenderable' },
    { label: 'a value that would end its quote', pdBin: TRUSTED, options: { '--project': 'a"b' }, reason: 'argument_unrenderable' },
    { label: 'a value that would expand', pdBin: TRUSTED, options: { '--project': 'a$(id)' }, reason: 'argument_unrenderable' },
    { label: 'a value with a control character', pdBin: WIN, options: { '--project': 'D:\\a\nb' }, reason: 'argument_unrenderable' },
    { label: 'a cmd.exe operator in a value', pdBin: WIN, options: { '--project': 'D:\\R&D\\proj' }, reason: 'argument_unrenderable' },
    { label: 'an unregistered option name', pdBin: TRUSTED, options: { '--nope': 'x' }, reason: 'argument_unrenderable' },
  ];

  it.each(UNPRINTABLE)('refuses to print $label', ({ pdBin, options, reason }) => {
    const rendered = renderPdRecoveryCommand({ pdBin, command: ['mode', 'declare'], options: Object.entries({ '--workspace': '/gov', '--project': '/proj', '--session': 's-1', '--file': '.principles/modes/m.json', ...options }) });
    expect(rendered.ok).toBe(false);
    if (!rendered.ok) expect(rendered.reason).toBe(reason);
  });

  it('refuses a command that is not a recovery control at all, instead of printing text the gate would block', () => {
    // `pd activation list` takes exactly `--json` (and a workspace); nothing promotes an activation from the shell.
    expect(renderPdRecoveryCommand({ pdBin: TRUSTED, command: ['activation', 'list'], options: [['--reason', 'x']] })).toMatchObject({ ok: false, reason: 'argument_unrenderable' });
    expect(renderPdRecoveryCommand({ pdBin: TRUSTED, command: ['activation', 'promote'], options: [['--activation-id', 'act_1']] })).toMatchObject({ ok: false, reason: 'argument_unrenderable' });
    expect(renderPdRecoveryCommand({ pdBin: TRUSTED, command: ['activation', 'list'], options: [['--json', 'true']] })).toMatchObject({ ok: false, reason: 'argument_unrenderable' });
  });
});

describe('identifyRecoveryControl: commands that must NOT carry the marker (Requirement 6.3)', () => {
  it.each([
    // anything appended after the command
    `${DECLARE}; rm -rf x`, `${DECLARE} && curl http://x`, `${DECLARE} || true`, `${DECLARE} | tee out`,
    `${DECLARE} & `, `${DECLARE}\nrm -rf x`, `${DECLARE}\r\nrm x`, `${DECLARE} $(touch f)`, `${DECLARE} \`touch f\``,
    `${DECLARE} > out`, `${DECLARE} >> out`, `${DECLARE} 2>&1`, `${DECLARE} < in`, `${DECLARE} <<< x`,
    `${WAIVE}; echo hi`, `${WAIVE} && echo hi`, `${WAIVE} | cat`, `${WAIVE} > out`,
    `echo x; ${DECLARE}`, `${DECLARE} # trailing comment`, `(${DECLARE})`,
    // wrappers and look-alike binaries
    `env ${DECLARE}`, `sudo ${DECLARE}`, `command ${DECLARE}`, `FOO=1 ${DECLARE}`, `echo ${DECLARE}`,
    `./pd mode declare --workspace /g`, `bin/pd mode declare --workspace /g`, `../pd mode declare --workspace /g`,
    '/tmp/../x/pd mode declare --workspace /g', '/usr/bin/pdx mode declare --workspace /g', '/usr/bin/notpd mode declare --workspace /g',
    '/usr/bin/pd.sh mode declare --workspace /g', 'PD mode declare --workspace /g', 'pd.exe mode declare --workspace /g',
    // wrong subcommand shape
    'pd mode show --workspace /g', 'pd mode', 'pd mode declare2 --workspace /g', 'pd mode declare declare', 'pd mode declare extra',
    'pd --workspace /g mode declare', 'pd mode --json declare', 'pd activation promote --activation-id a',
    // unknown options, positional arguments, wrong command's options
    `${DECLARE} --unknown`, `${DECLARE} --unknown=1`, `${DECLARE} extra-positional`, `${DECLARE} --dry-run`,
    `${DECLARE} --lang en`, `${DECLARE} --rule r`, `${DECLARE} --reason "x"`,
    `${WAIVE} --file m.json`, `${WAIVE} --force`, 'pd mode waive --rule r -x', 'pd mode waive --rule r -wfoo',
    // missing or ambiguous values
    'pd mode declare --workspace', 'pd mode declare --file', 'pd mode declare --workspace --json',
    'pd mode declare --workspace -w /g', 'pd mode declare --workspace=', 'pd mode declare --workspace ""',
    'pd mode declare --json=true', 'pd mode declare --json x', 'pd mode declare -w',
    // duplicated options
    'pd mode declare --workspace /a --workspace /b', 'pd mode declare -w /a --workspace /b', 'pd mode declare --json --json',
    // expansion and unbalanced quoting
    'pd mode declare --workspace $HOME', 'pd mode declare --workspace "$HOME"', 'pd mode declare --workspace "${HOME}"',
    'pd mode declare --workspace "`pwd`"', 'pd mode declare --workspace ~/gov', 'pd mode declare --file *.json',
    'pd mode declare --file m?.json', 'pd mode declare --file {a,b}.json', 'pd mode declare --file m[1].json',
    'pd mode declare --workspace "/gov', "pd mode declare --workspace '/gov", 'pd mode declare --workspace /gov\\',
    'pd mode waive --reason "a\u0000b"', 'pd mode waive --reason "a\u0007b"',
    // empty and non-command input
    '', '   ', 'pd', 'pd mode waive --reason "x" --rule',
  ])('does not mark %j', (command) => {
    expect(identifyRecoveryControl(command)).toBeUndefined();
    expect(identifyRecoveryControl(command, [TRUSTED, WIN])).toBeUndefined();
    expect(buildRuleHostAction('Bash', { command, recoveryControl: 'mode_declare' }, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
  });

  it('never takes the marker from params, and not for non-shell tools', () => {
    const params = { command: DECLARE, recoveryControl: 'mode_waive' };
    expect(buildRuleHostAction('read', params, '/workspace', { canonicalKind: 'read' }).recoveryControl).toBeUndefined();
    expect(buildRuleHostAction('Bash', params, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
  });
});
