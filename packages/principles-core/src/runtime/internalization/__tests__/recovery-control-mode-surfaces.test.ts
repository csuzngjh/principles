/**
 * Task 9.1 (rule-policy-precondition-evidence, Requirement 6.1-6.3): the CLI recovery
 * control registry carries `mode_declare` and `mode_waive`, and the host-owned marker is
 * set only when the WHOLE command is one `pd mode declare|waive` invocation with that
 * command's own options. Anything chained after it, any expansion, any unknown option
 * leaves the marker unset.
 */
import { describe, expect, it } from 'vitest';
import { RECOVERY_CONTROL_SURFACES } from '../../activation/recovery-control-surfaces.js';
import { verifyRecoveryProbeComposition } from '../../activation/recovery-composition.js';
import { buildToolSemanticRegistry } from '../tool-semantic-registry.js';
import { classifyCommandRisk, identifyRecoveryControl } from '../bash-risk.js';
import { buildRuleHostAction } from '../rule-host-input-builder.js';

const DECLARE = 'pd mode declare --workspace /gov --project /proj --session s-1 --file .principles/modes/m.json';
const WAIVE = 'pd mode waive --workspace /gov --project /proj --session s-1 --rule rule-a --reason "this check does not apply here"';

describe('recovery control registry: mode surfaces (Requirement 6.1)', () => {
  it('registers mode_declare and mode_waive as CLI surfaces with the design probes', () => {
    const declare = RECOVERY_CONTROL_SURFACES.find((surface) => surface.capabilityId === 'mode_declare');
    const waive = RECOVERY_CONTROL_SURFACES.find((surface) => surface.capabilityId === 'mode_waive');
    expect(declare).toMatchObject({ channel: 'cli', cliCommand: 'pd mode declare --workspace w --project p --session s --file .principles/modes/probe.json' });
    expect(waive).toMatchObject({ channel: 'cli', cliCommand: 'pd mode waive --workspace w --project p --session s --rule r --reason "probe reason long enough to pass"' });
  });

  it('every registered CLI probe is recognised as exactly its own capability (replay parity with the gate self-check)', () => {
    for (const surface of RECOVERY_CONTROL_SURFACES) {
      if (surface.channel !== 'cli' || surface.cliCommand === undefined) continue;
      if (surface.capabilityId === 'mode_declare' || surface.capabilityId === 'mode_waive') {
        expect(identifyRecoveryControl(surface.cliCommand), surface.capabilityId).toBeUndefined();
      } else {
        expect(identifyRecoveryControl(surface.cliCommand), surface.capabilityId).toBe(surface.capabilityId);
      }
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
    const trusted = '/opt/principles-disciple/bin/pd';
    const trustedCommand = command.replace(/^pd/, `"${trusted}"`);
    expect(identifyRecoveryControl(command)).toBeUndefined();
    expect(identifyRecoveryControl(trustedCommand, [trusted])).toBe(expected);
    expect(buildRuleHostAction('Bash', { command }, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
    expect(classifyCommandRisk(command)).not.toBe('safe');
  });

  it('does not trust bare pd or a same-named Windows .cmd shim spelling', () => {
    expect(identifyRecoveryControl(DECLARE)).toBeUndefined();
    expect(identifyRecoveryControl('pd.cmd mode declare --workspace /gov --project /proj')).toBeUndefined();
    expect(identifyRecoveryControl('.\\pd.cmd mode declare --workspace /gov --project /proj')).toBeUndefined();
    expect(identifyRecoveryControl('./pd mode declare --workspace /gov --project /proj')).toBeUndefined();
  });

  it('keeps recognising the two pre-existing surfaces unchanged', () => {
    expect(identifyRecoveryControl('pd activation list --json')).toBe('pd_status');
    expect(identifyRecoveryControl('pd activation deactivate --activation-id act_1 -w /w')).toBe('rulecode_deactivate');
  });
});

describe('identifyRecoveryControl: an absolute pd path is trusted only when the caller lists it (Requirement 6.3)', () => {
  const REST = 'mode declare --workspace /gov --project /proj';
  const TRUSTED = '/opt/principles disciple/bin/pd';
  it.each([
    '/usr/local/bin/pd', 'C:/tools/pd.exe', '/home/me/.pd/runtime/pd.cmd',
  ])('does not recognise %s by default', (path) => {
    expect(identifyRecoveryControl(`${path} ${REST}`)).toBeUndefined();
    expect(identifyRecoveryControl(`"${path}" ${REST}`)).toBeUndefined();
    expect(identifyRecoveryControl(`${path} ${REST}`, [])).toBeUndefined();
  });
  it('recognises the listed path (quoted when it has spaces) and no other path', () => {
    expect(identifyRecoveryControl(`"${TRUSTED}" ${REST}`, [TRUSTED])).toBe('mode_declare');
    expect(identifyRecoveryControl(`'${TRUSTED}' mode waive --rule r`, [TRUSTED])).toBe('mode_waive');
    expect(identifyRecoveryControl(`"${TRUSTED}" ${REST}`, ['/opt/other/bin/pd'])).toBeUndefined();
    expect(identifyRecoveryControl(`/tmp/pd ${REST}`, [TRUSTED])).toBeUndefined();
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

  it('a trusted Windows path matches case-insensitively with either separator only on win32', () => {
    const trusted = 'C:\\Users\\Me\\.pd\\bin\\pd.exe';
    const command = `"c:/users/me/.pd/bin/PD.EXE" ${REST}`;
    expect(identifyRecoveryControl(command, [trusted])).toBe(process.platform === 'win32' ? 'mode_declare' : undefined);
  });
  it('bare pd remains untrusted even when a trusted absolute path is supplied', () => {
    expect(identifyRecoveryControl(`pd ${REST}`, ['/usr/local/bin/pd'])).toBeUndefined();
    expect(identifyRecoveryControl('pd activation list --json', [])).toBe('pd_status');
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
  const probes = RECOVERY_CONTROL_SURFACES.flatMap((surface) => (surface.channel === 'cli' && surface.cliCommand !== undefined
    ? [{ probeId: surface.capabilityId, toolName: 'Bash', params: { command: surface.cliCommand } }]
    : []));

  it('the live legacy rule keeps allowing its own two controls but is named as the blocker of the mode controls', () => {
    const activationOnly = probes.filter((probe) => probe.probeId === 'pd_status' || probe.probeId === 'rulecode_deactivate');
    expect(verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'legacy-live', implementationCode: LEGACY_CODE }], probes: activationOnly, projectDir: '/workspace', toolSemantics })).toEqual({ ok: true });
    const result = verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'legacy-live', implementationCode: LEGACY_CODE }], probes, projectDir: '/workspace', toolSemantics });
    expect(result).toMatchObject({ ok: false, blockerArtifactId: 'legacy-live' });
    expect(result.ok === false && ['mode_declare', 'mode_waive'].includes(result.probeId)).toBe(true);
  });

  it('a mode probe written as unproven bare pd fails closed instead of being trusted implicitly', () => {
    const result = verifyRecoveryProbeComposition({ artifacts: [{ artifactId: 'current', implementationCode: CURRENT_CODE }], probes, projectDir: '/workspace', toolSemantics });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.probeId).toBe('mode_declare');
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
    // unquoted backslash path (the shell would strip the separators)
    'C:\\tools\\pd.exe mode declare --workspace /g',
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
    expect(buildRuleHostAction('Bash', { command, recoveryControl: 'mode_declare' }, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
  });

  it('never takes the marker from params, and not for non-shell tools', () => {
    const params = { command: DECLARE, recoveryControl: 'mode_waive' };
    expect(buildRuleHostAction('read', params, '/workspace', { canonicalKind: 'read' }).recoveryControl).toBeUndefined();
    expect(buildRuleHostAction('Bash', params, '/workspace', { canonicalKind: 'execute' }).recoveryControl).toBeUndefined();
  });
});
