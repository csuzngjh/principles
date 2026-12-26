import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { computeDeclarationCrossCheck } from '../rule-policy/credibility.js';
import type { ModeDeclarationV2 } from '../rule-policy/mode-declaration.js';

/**
 * Property 29 (design.md): cross-check scores are proportions of parseable
 * declaration items corroborated by trajectory order. The oracle is deliberately
 * independent of the implementation's free-text parser: generated inputs use
 * canonical path/command spellings so the oracle knows the parseable items by
 * construction. Parser edge cases are pinned in credibility.test.ts.
 */

const PATHS = ['src/a.ts', 'src/deep/b.ts', 'docs/readme.md', 'package.json'] as const;
const COMMANDS = ['npm test', 'npm run build', 'git status', 'vitest run'] as const;

type GeneratedCall = {
  kind: 'read' | 'search' | 'write' | 'execute' | 'other';
  outcome: 'success' | 'blocked';
  command?: string;
  accessPaths?: string[];
};

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function accessContains(access: string, cited: string): boolean {
  return access === '.' || access === cited || cited.startsWith(`${access}/`);
}

function oracleReference(citedPaths: readonly string[], calls: readonly GeneratedCall[]): number | null {
  const cited = unique(citedPaths);
  if (cited.length === 0) return null;
  const accesses = calls
    .filter((call) => call.outcome !== 'blocked' && (call.kind === 'read' || call.kind === 'search'))
    .flatMap((call) => call.accessPaths ?? []);
  const matched = cited.filter((path) => accesses.some((access) => accessContains(access, path))).length;
  return matched / cited.length;
}

function commandKey(command: string): string {
  const [name = '', subcommand = ''] = command.split(/\s+/);
  return subcommand === '' || subcommand.startsWith('-') ? name : `${name} ${subcommand}`;
}

function oracleCommand(claimedCommands: readonly string[], calls: readonly GeneratedCall[]): number | null {
  const claimed = unique(claimedCommands.map(commandKey));
  if (claimed.length === 0) return null;
  let lastWrite = -1;
  calls.forEach((call, index) => {
    if (call.kind !== 'write' || call.outcome === 'blocked') return;
    const paths = call.accessPaths ?? [];
    if (paths.length > 0 && paths.every((path) => path.startsWith('.principles/modes/'))) return;
    lastWrite = index;
  });
  const executed = new Set(
    calls.slice(lastWrite + 1)
      .filter((call) => call.kind === 'execute' && call.outcome !== 'blocked' && call.command !== undefined)
      .map((call) => commandKey(call.command ?? '')),
  );
  const matched = claimed.filter((command) => executed.has(command)).length;
  return matched / claimed.length;
}

const pathList = (min: number, max: number) => fc.array(fc.constantFrom(...PATHS), { minLength: min, maxLength: max }).map(unique);
const commandList = (min: number, max: number) => fc.array(fc.constantFrom(...COMMANDS), { minLength: min, maxLength: max }).map(unique);

const accessForPath = (path: string) => fc.constantFrom(
  path,
  path.includes('/') ? path.slice(0, path.indexOf('/')) : path,
  '.',
  'unrelated',
);

const accessPathList = fc.array(fc.constantFrom(...PATHS).chain(accessForPath), { minLength: 1, maxLength: 2 }).map(unique);

const generatedCall: fc.Arbitrary<GeneratedCall> = fc.oneof(
  fc.record({
    kind: fc.constantFrom('read' as const, 'search' as const),
    outcome: fc.constantFrom('success' as const, 'blocked' as const),
    accessPaths: accessPathList,
  }),
  fc.record({
    kind: fc.constant('write' as const),
    outcome: fc.constantFrom('success' as const, 'blocked' as const),
    accessPaths: fc.array(fc.constantFrom(...PATHS, '.principles/modes/session.json'), { minLength: 1, maxLength: 2 }).map(unique),
  }),
  fc.record({
    kind: fc.constant('execute' as const),
    outcome: fc.constantFrom('success' as const, 'blocked' as const),
    command: fc.constantFrom(...COMMANDS),
  }),
  fc.record({
    kind: fc.constant('other' as const),
    outcome: fc.constantFrom('success' as const, 'blocked' as const),
  }),
);

function declaration(cited: readonly string[], claimed: readonly string[], includeNotRun: boolean): ModeDeclarationV2 {
  return {
    version: 2,
    situation: { class: 'substantial', reason: 'property declaration' },
    mode: 'plan',
    decisionBasis: { principles: [], rationale: 'Cross-check property test declaration rationale.' },
    acts: {
      investigate: {
        findings: cited.length === 0
          ? [{ fact: 'no parseable citation', evidence: 'operator note', verified: true }]
          : cited.map((path, index) => ({ fact: `fact ${index}`, evidence: `${path}:${index + 1}`, verified: true })),
        existing: [],
        affected: [],
      },
      verify: {
        checks: [
          ...claimed.map((command, index) => ({ what: `check ${index}`, how: command, result: 'pass' as const })),
          ...(includeNotRun ? [{ what: 'not run', how: 'npm test', result: 'not_run' as const }] : []),
        ],
        gaps: [],
      },
    },
  };
}

describe('Property 29: declaration cross-check scores', () => {
  it('reference and command scores equal independent proportions over parseable items', () => {
    fc.assert(fc.property(
      fc.record({
        cited: pathList(0, 4),
        claimed: commandList(0, 4),
        includeNotRun: fc.boolean(),
        calls: fc.array(generatedCall, { minLength: 0, maxLength: 30 }),
      }),
      ({ cited, claimed, includeNotRun, calls }) => {
        const result = computeDeclarationCrossCheck({
          platform: 'linux',
          declaration: declaration(cited, claimed, includeNotRun),
          calls,
        });
        expect(result.investigate?.score).toBe(oracleReference(cited, calls));
        expect(result.verify?.score).toBe(oracleCommand(claimed, calls));
      },
    ), { numRuns: 200 });
  });
});
