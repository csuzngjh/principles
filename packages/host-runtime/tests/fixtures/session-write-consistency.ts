/**
 * One shared session history used by every host's provider test, so "the three
 * hosts compute the same `sessionWriteTargets.lowerBound` for the same rows" is
 * checked against a single constant rather than three hand-copied numbers.
 */
export interface ConsistencyRow {
  kind: 'write' | 'read' | 'execute';
  filePath?: string;
  command?: string;
  outcome: string;
}

export const CONSISTENCY_ROWS: readonly ConsistencyRow[] = [
  { kind: 'write', filePath: 'src/a.ts', outcome: 'success' },
  { kind: 'write', filePath: 'src/a.ts', outcome: 'failure' }, // duplicate target
  { kind: 'write', filePath: 'src/b.ts', outcome: 'unknown' }, // unknown outcome still counts
  { kind: 'write', filePath: '<path:c.ts>', outcome: 'success' }, // directory unprovable: not counted
  { kind: 'write', filePath: '.principles/plans/p.json', outcome: 'success' }, // built-in exemption
  { kind: 'write', filePath: 'src/d.ts', outcome: 'blocked' }, // blocked: not counted
  { kind: 'read', filePath: 'src/r.ts', outcome: 'success' },
  { kind: 'execute', command: 'ls', outcome: 'success' },
];

export const CONSISTENCY_CURRENT_TARGET = 'src/cur.ts';

/** a.ts, b.ts and the current target. */
export const CONSISTENCY_EXPECTED_LOWER_BOUND = 3;
