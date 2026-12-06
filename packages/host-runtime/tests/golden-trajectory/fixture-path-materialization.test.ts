import { describe, expect, it } from 'vitest';
import { materializeFixturePathsForPlatform } from './harness.js';

const windowsResolve = (value: string): string => value === '/repo' ? 'D:\\repo' : value;

function fixtureSource() {
  return {
    events: [
      {
        row: {
          project_dir: '/repo',
          params_json: JSON.stringify({
            file_path: '/repo/src/a.ts',
            relative: 'src/a.ts',
            command: 'cd /repo && npm test',
            patch: '*** Update File: /repo/src/a.ts\n@@\n-a\n+b',
            synthetic: '<tool:apply_patch>',
            sibling: '/repo-other/src/a.ts',
            repository: '/repository/src/a.ts',
          }),
        },
      },
    ],
    currentCall: {
      invocationInput: {
        projectDir: '/repo',
        params: {
          file_path: '/repo/./src/../src/a.ts',
          nested: [{ file_path: '/repo/lib/a.ts' }],
          synthetic: '<tool:apply_patch>',
        },
      },
    },
    assembly: {
      assemblyExpectation: {
        currentNormalizedPath: '<tool:apply_patch>',
      },
    },
  };
}

describe('golden trajectory fixture path materialization', () => {
  it('is a semantic no-op off Windows while still isolating the execution copy', () => {
    const source = fixtureSource();
    const materialized = materializeFixturePathsForPlatform(source, 'linux', () => {
      throw new Error('non-Windows materialization must not resolve host paths');
    });

    expect(materialized).toEqual(source);
    expect(materialized).not.toBe(source);
    expect(materialized.events[0].row.project_dir).toBe('/repo');
  });

  it('maps the virtual POSIX project root into the host-resolved root on Windows', () => {
    const source = fixtureSource();
    const serializedBefore = JSON.stringify(source);
    const materialized = materializeFixturePathsForPlatform(source, 'win32', windowsResolve);
    const params = JSON.parse(materialized.events[0].row.params_json);

    expect(materialized.events[0].row.project_dir).toBe('D:\\repo');
    expect(params.file_path).toBe('D:\\repo/src/a.ts');
    expect(params.command).toBe('cd D:\\repo && npm test');
    expect(params.patch).toContain('*** Update File: D:\\repo/src/a.ts\n');
    expect(materialized.currentCall.invocationInput.projectDir).toBe('D:\\repo');
    expect(materialized.currentCall.invocationInput.params.file_path).toBe('D:\\repo/./src/../src/a.ts');
    expect(materialized.currentCall.invocationInput.params.nested[0].file_path).toBe('D:\\repo/lib/a.ts');
    expect(JSON.stringify(source)).toBe(serializedBefore);
  });

  it('preserves relative paths, synthetic targets, and non-/repo sibling roots', () => {
    const materialized = materializeFixturePathsForPlatform(fixtureSource(), 'win32', windowsResolve);
    const params = JSON.parse(materialized.events[0].row.params_json);

    expect(params.relative).toBe('src/a.ts');
    expect(params.synthetic).toBe('<tool:apply_patch>');
    expect(params.sibling).toBe('/repo-other/src/a.ts');
    expect(params.repository).toBe('/repository/src/a.ts');
    expect(materialized.currentCall.invocationInput.params.synthetic).toBe('<tool:apply_patch>');
    expect(materialized.assembly.assemblyExpectation.currentNormalizedPath).toBe('<tool:apply_patch>');
  });

  it('keeps malformed params_json malformed instead of repairing or hiding it', () => {
    const source = fixtureSource();
    source.events[0].row.params_json = '{"file_path":"/repo/src/a.ts"';
    const materialized = materializeFixturePathsForPlatform(source, 'win32', windowsResolve);

    expect(materialized.events[0].row.params_json).toBe('{"file_path":"/repo/src/a.ts"');
  });
});
