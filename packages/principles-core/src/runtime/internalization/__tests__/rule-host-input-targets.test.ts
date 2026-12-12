/**
 * Task 11.5 (rule-policy Requirements 7.7, 10.12; design.md section 7): the
 * `action.targetPaths` and `action.commandClasses` evidence on RuleHostInput.
 *
 * Contract under test:
 *   - targetPaths: complete set of normalized policy keys, or ABSENT when the
 *     full set cannot be proven. Never a partial list.
 *   - commandClasses: [] means "classified, no class"; ABSENT means "cannot classify"
 *     and no positive commit/push proof survives the unparsed fallback.
 *   - calls that need neither field keep their pre-existing output byte for byte.
 */
import { describe, expect, it } from 'vitest';
import { buildRuleHostAction } from '../rule-host-input-builder.js';

const PATCH_FORMAT = 'file-header-patch' as const;

function patch(...headers: string[]): string {
  return ['*** Begin Patch', ...headers, '*** End Patch'].join('\n');
}

function writeAction(
  params: Record<string, unknown>,
  projectDir = '/project',
  extra: { writePayloadFormat?: typeof PATCH_FORMAT; platform?: string } = {},
) {
  return buildRuleHostAction('apply_patch', params, projectDir, { canonicalKind: 'write', ...extra });
}

describe('action.targetPaths', () => {
  it('lists every file header of a multi-file patch as policy keys in payload order', () => {
    const action = writeAction(
      { command: patch('*** Update File: src/a.ts', '*** Add File: docs/b.md', '*** Delete File: old/c.ts') },
      '/project',
      { writePayloadFormat: PATCH_FORMAT, platform: 'linux' },
    );
    expect(action.targetPaths).toEqual(['src/a.ts', 'docs/b.md', 'old/c.ts']);
  });

  it('reads the patch from input and patch carriers as well as command', () => {
    for (const carrier of ['input', 'patch', 'command']) {
      const action = writeAction({ [carrier]: patch('*** Update File: src/a.ts') }, '/project', { writePayloadFormat: PATCH_FORMAT, platform: 'linux' });
      expect(action.targetPaths).toEqual(['src/a.ts']);
    }
  });

  it('lowercases keys and accepts mixed separators on win32', () => {
    const action = writeAction(
      { command: patch('*** Update File: Src\\Mixed/File.TS', '*** Add File: D:\\Proj\\Docs\\B.md', '*** Move to: d:/proj/NEW/c.ts') },
      'D:\\Proj',
      { writePayloadFormat: PATCH_FORMAT, platform: 'win32' },
    );
    expect(action.targetPaths).toEqual(['src/mixed/file.ts', 'docs/b.md', 'new/c.ts']);
  });

  it('keeps case on posix and de-duplicates a moved file', () => {
    const action = writeAction(
      { command: patch('*** Move from: Src/A.ts', '*** Move to: Src/A.ts') },
      '/project',
      { writePayloadFormat: PATCH_FORMAT, platform: 'linux' },
    );
    expect(action.targetPaths).toEqual(['Src/A.ts']);
  });

  it('is absent when the patch cannot be parsed or declares no target', () => {
    for (const command of ['not a patch', patch(), patch('*** Update File:    ')]) {
      const action = writeAction({ command }, '/project', { writePayloadFormat: PATCH_FORMAT, platform: 'linux' });
      expect(action.targetPaths).toBeUndefined();
      expect(Object.hasOwn(action, 'targetPaths')).toBe(false);
    }
    expect(Object.hasOwn(writeAction({}, '/project', { writePayloadFormat: PATCH_FORMAT, platform: 'linux' }), 'targetPaths')).toBe(false);
  });

  it('is absent when the patch exceeds 1 MiB', () => {
    const big = patch('*** Update File: src/a.ts', `+${'x'.repeat(1024 * 1024)}`);
    const action = writeAction({ command: big }, '/project', { writePayloadFormat: PATCH_FORMAT, platform: 'linux' });
    expect(Object.hasOwn(action, 'targetPaths')).toBe(false);
  });

  it('is absent (never partial) when any header is outside the project root or unprovable', () => {
    const outside = [
      '*** Add File: /elsewhere/x.ts',
      '*** Add File: ../escape.ts',
      '*** Add File: src/../../escape.ts',
      '*** Add File: <path:x.ts>',
      '*** Add File: C:drive-relative.ts',
      '*** Add File: .',
    ];
    for (const header of outside) {
      const action = writeAction(
        { command: patch('*** Update File: src/a.ts', header) },
        '/project',
        { writePayloadFormat: PATCH_FORMAT, platform: 'linux' },
      );
      expect(Object.hasOwn(action, 'targetPaths'), header).toBe(false);
    }
  });

  it('resolves single-file write tools from the structured path', () => {
    const relative = buildRuleHostAction('write', { file_path: 'src/Index.ts', content: 'x' }, '/project', { canonicalKind: 'write', platform: 'linux' });
    expect(relative.targetPaths).toEqual(['src/Index.ts']);
    const absolute = buildRuleHostAction('write', { path: 'D:\\Proj\\Src\\Index.ts' }, 'D:\\Proj', { canonicalKind: 'write', platform: 'win32' });
    expect(absolute.targetPaths).toEqual(['src/index.ts']);
  });

  it('is absent for single-file writes without a provable in-project target', () => {
    const cases: Record<string, unknown>[] = [
      {},
      { file_path: '/elsewhere/x.ts' },
      { file_path: '../x.ts' },
      { file_path: 42 },
      { file_path: '.' },
    ];
    for (const params of cases) {
      const action = buildRuleHostAction('write', params, '/project', { canonicalKind: 'write', platform: 'linux' });
      expect(Object.hasOwn(action, 'targetPaths'), JSON.stringify(params)).toBe(false);
    }
  });

  it('is absent for a patch tool whose write payload format is not declared', () => {
    const action = writeAction({ command: patch('*** Update File: src/a.ts') }, '/project', { platform: 'linux' });
    expect(Object.hasOwn(action, 'targetPaths')).toBe(false);
  });

  it('defaults the key platform to the running platform', () => {
    const action = buildRuleHostAction('write', { file_path: 'Src/A.ts' }, process.platform === 'win32' ? 'C:\\p' : '/p', { canonicalKind: 'write' });
    expect(action.targetPaths).toEqual([process.platform === 'win32' ? 'src/a.ts' : 'Src/A.ts']);
  });
});

describe('action.commandClasses', () => {
  const classesOf = (command: unknown) => buildRuleHostAction('Bash', { command }, '/project', { canonicalKind: 'execute' }).commandClasses;

  it('names commit, publish and rewrite effects', () => {
    expect(classesOf('git commit -m x')).toEqual(['vcs_commit']);
    expect(classesOf('git push origin main')).toEqual(['vcs_publish']);
    expect(classesOf('git push --force origin main')).toEqual(['vcs_rewrite']);
    expect(classesOf('git commit -m x && git push')).toEqual(['vcs_commit', 'vcs_publish']);
  });

  it('uses an empty array for a classified command with no class (read-only git, plain commands)', () => {
    for (const command of ['git status', 'git log --oneline', 'ls -la', '']) {
      const action = buildRuleHostAction('Bash', { command }, '/project', { canonicalKind: 'execute' });
      expect(Object.hasOwn(action, 'commandClasses'), command).toBe(typeof command === 'string');
      expect(action.commandClasses, command).toEqual([]);
    }
  });

  it('is absent when the command has no positive vcs proof or is not a string', () => {
    for (const command of ['$CMD push', 'echo $(git status', undefined, 7]) {
      const action = buildRuleHostAction('Bash', { command }, '/project', { canonicalKind: 'execute' });
      expect(Object.hasOwn(action, 'commandClasses'), String(command)).toBe(false);
    }
  });

  it('keeps positive proof that appears before an opaque tail', () => {
    expect(classesOf('git commit -m x && $CMD')).toEqual(['vcs_commit']);
  });

  it('reads the args carrier like recoveryControl does', () => {
    const action = buildRuleHostAction('Bash', { args: 'git commit -m x' }, '/project', { canonicalKind: 'execute' });
    expect(action.commandClasses).toEqual(['vcs_commit']);
  });

  it('is only produced for execute actions', () => {
    for (const kind of ['read', 'search', 'write', 'agent', 'other'] as const) {
      const action = buildRuleHostAction('Tool', { command: 'git commit -m x' }, '/project', { canonicalKind: kind });
      expect(Object.hasOwn(action, 'commandClasses'), kind).toBe(false);
    }
  });

  it('does not produce targetPaths for execute actions', () => {
    const action = buildRuleHostAction('Bash', { command: 'git commit -m x' }, '/project', { canonicalKind: 'execute' });
    expect(Object.hasOwn(action, 'targetPaths')).toBe(false);
  });

  it('coexists with recoveryControl', () => {
    const shim = '/opt/principles-disciple/bin/pd';
    const action = buildRuleHostAction('Bash', { command: `${shim} activation list --json` }, '/project', { canonicalKind: 'execute', trustedPdBinaries: [shim] });
    expect(action.recoveryControl).toBe('pd_status');
    expect(action.commandClasses).toEqual([]);
  });

  it('is produced for a bare pd activation call, which is not a recovery control (RulePolicy audit R1)', () => {
    const action = buildRuleHostAction('Bash', { command: 'pd activation list --json' }, '/project', { canonicalKind: 'execute' });
    expect(Object.hasOwn(action, 'recoveryControl')).toBe(false);
    expect(action.commandClasses).toEqual([]);
  });
});

describe('calls that need neither field', () => {
  it('keep the exact pre-existing key set and bytes for read/search/agent and legacy hint-only calls', () => {
    for (const kind of ['read', 'search', 'agent', 'other'] as const) {
      const action = buildRuleHostAction('Tool', { file_path: 'src/a.ts' }, '/project', { canonicalKind: kind });
      expect(Object.keys(action), kind).toEqual(['toolName', 'normalizedPath', 'targetEvidence', 'paramsSummary', 'canonicalKind']);
    }
    const bare = buildRuleHostAction('Tool', { file_path: 'src/a.ts' }, '/project');
    expect(JSON.stringify(bare)).toBe(
      '{"toolName":"Tool","normalizedPath":"src/a.ts","targetEvidence":"structured_path","paramsSummary":{"file_path":"src/a.ts"}}',
    );
  });

  it('adds nothing to a write action that has no provable targets', () => {
    const action = buildRuleHostAction('write', {}, '/project', { canonicalKind: 'write' });
    expect(Object.keys(action)).toEqual(['toolName', 'normalizedPath', 'targetEvidence', 'paramsSummary', 'canonicalKind']);
  });
});
