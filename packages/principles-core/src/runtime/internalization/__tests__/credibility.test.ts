import { describe, expect, it } from 'vitest';
import { computeDeclarationCrossCheck, type CredibilityToolCall } from '../rule-policy/credibility.js';
import type { ModeDeclarationV2 } from '../rule-policy/mode-declaration.js';

function declaration(acts: ModeDeclarationV2['acts']): ModeDeclarationV2 {
  return {
    version: 2,
    situation: { class: 'substantial', reason: 'test declaration' },
    mode: 'test',
    acts,
    decisionBasis: { principles: [], rationale: 'Cross-check unit test declaration rationale.' },
  };
}

function call(input: Partial<CredibilityToolCall> & Pick<CredibilityToolCall, 'kind'>): CredibilityToolCall {
  return { outcome: 'success', ...input };
}

describe('computeDeclarationCrossCheck', () => {
  it('scores distinct referenced paths that were read or searched before declaration', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        investigate: {
          findings: [
            { fact: 'read implementation', evidence: 'src/read.ts:12', verified: true },
            { fact: 'missing evidence', evidence: '`src/missed.ts` lines 1-5', verified: true },
            { fact: 'not a file reference', evidence: 'command output and operator note', verified: true },
          ],
          existing: [],
          affected: [],
        },
      }),
      calls: [call({ kind: 'read', accessPaths: ['src/read.ts'] })],
    });

    expect(result.investigate).toEqual({ kind: 'reference', score: 0.5 });
  });

  it('normalizes ./ prefixes, line suffixes and case before matching access paths', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'win32',
      declaration: declaration({
        investigate: {
          findings: [
            { fact: 'one', evidence: './Src/App.Ts:42', verified: true },
            { fact: 'duplicate same file', evidence: 'src/app.ts#L9', verified: true },
          ],
          existing: [],
          affected: [],
        },
      }),
      calls: [call({ kind: 'read', accessPaths: ['src/app.ts'] })],
    });

    expect(result.investigate).toEqual({ kind: 'reference', score: 1 });
  });

  it('returns null for the reference score when no investigate evidence parses as a project-relative path', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        investigate: {
          findings: [{ fact: 'inference', evidence: 'operator said so', verified: false }],
          existing: [],
          affected: [],
        },
      }),
      calls: [call({ kind: 'read', accessPaths: ['src/read.ts'] })],
    });

    expect(result.investigate).toEqual({ kind: 'reference', score: null });
  });

  it('does not count blocked reads or parent paths that do not contain the cited file', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        investigate: {
          findings: [{ fact: 'one', evidence: 'src/read.ts', verified: true }],
          existing: [],
          affected: [],
        },
      }),
      calls: [
        call({ kind: 'read', outcome: 'blocked', accessPaths: ['src/read.ts'] }),
        call({ kind: 'search', accessPaths: ['src/read'] }),
      ],
    });

    expect(result.investigate).toEqual({ kind: 'reference', score: 0 });
  });

  it('scores verify commands by command name plus subcommand after the last substantive write', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        verify: {
          checks: [
            { what: 'tests', how: 'npm test -- --runInBand', result: 'pass' },
            { what: 'lint', how: 'npm run lint | tee lint.log', result: 'pass' },
            { what: 'not a command', how: 'looked carefully', result: 'pass' },
          ],
          gaps: [],
        },
      }),
      calls: [
        call({ kind: 'execute', command: 'git status --short' }),
        call({ kind: 'write', accessPaths: ['src/a.ts'] }),
        call({ kind: 'execute', command: 'npm test -- --runInBand' }),
        call({ kind: 'execute', command: 'npm run lint --silent' }),
      ],
    });

    // `looked carefully` is still a syntactically valid first shell fragment;
    // it counts as an unchecked claim rather than disappearing from the denominator.
    expect(result.verify).toEqual({ kind: 'command', score: 2 / 3 });
  });

  it('ignores the declaration file write when finding the last substantive write', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        verify: {
          checks: [{ what: 'tests', how: 'npm test', result: 'pass' }],
          gaps: [],
        },
      }),
      calls: [
        call({ kind: 'write', accessPaths: ['src/a.ts'] }),
        call({ kind: 'execute', command: 'npm test' }),
        call({ kind: 'write', accessPaths: ['.principles/modes/session.json'] }),
      ],
    });

    expect(result.verify).toEqual({ kind: 'command', score: 1 });
  });

  it('does not count commands that ran before the last write or blocked execute rows', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        verify: {
          checks: [
            { what: 'tests', how: 'npm test', result: 'pass' },
            { what: 'build', how: 'npm run build', result: 'pass' },
          ],
          gaps: [],
        },
      }),
      calls: [
        call({ kind: 'execute', command: 'npm test' }),
        call({ kind: 'write', accessPaths: ['src/a.ts'] }),
        call({ kind: 'execute', outcome: 'blocked', command: 'npm run build' }),
      ],
    });

    expect(result.verify).toEqual({ kind: 'command', score: 0 });
  });

  it('returns null for the command score when every check how is unparseable as a shell command', () => {
    const result = computeDeclarationCrossCheck({
      platform: 'linux',
      declaration: declaration({
        verify: {
          checks: [
            { what: 'observed', how: "'unterminated shell text", result: 'pass' },
            { what: 'not run', how: 'not run because the service was unavailable', result: 'not_run' },
          ],
          gaps: [],
        },
      }),
      calls: [call({ kind: 'execute', command: 'npm test' })],
    });

    expect(result.verify).toEqual({ kind: 'command', score: null });
  });
});
