/**
 * Property 1: session write count equals the reference model.
 *
 * The reference model below is deliberately naive and independent: it derives
 * keys from the generated semantic path (dir + file + case flag), never from the
 * rendered string, and shares no code with `session-write-targets.ts`.
 *
 * `fast-check` resolves from the hoisted workspace root (see behavior-history.property.test.ts).
 *
 * Validates: Requirements 1.1, 1.2, 1.3, 1.4
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { buildToolSemanticRegistry } from '@principles/core/runtime';
import { computeSessionWriteTargets, type SessionWriteRow } from '../src/session-write-targets.js';

const built = buildToolSemanticRegistry([
  { rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
  { rawToolName: 'Write', canonicalKind: 'write' },
  { rawToolName: 'Bash', canonicalKind: 'execute' },
  { rawToolName: 'Read', canonicalKind: 'read' },
]);
if (!built.ok) throw new Error('test registry invalid');
const toolSemantics = built.registry;

const NUM_RUNS = 200;
const EXEMPT_PREFIXES = ['.principles/modes/', 'memory/'];

type Platform = 'linux' | 'win32';
const ROOTS: Record<Platform, string> = { linux: '/proj', win32: 'C:\\Proj' };

// ---------- generated shapes ----------
type Form = 'rel' | 'dot' | 'abs' | 'absBack' | 'absLowerDrive';
interface OkTarget { kind: 'ok'; dir: string; file: string; upper: boolean; form: Form }
interface UnprovTarget { kind: 'unprov'; raw: string }
type Target = OkTarget | UnprovTarget;
interface RowSpec { tool: 'Write' | 'apply_patch' | 'Bash' | 'Read'; outcome: string; targets: Target[] }
interface Scenario { platform: Platform; rows: RowSpec[]; current: Target[] }

const NON_EXEMPT_DIRS = ['src', 'lib', 'docs', 'a/b', 'memoryx', '.principles/other', 'src/memory'];
const EXEMPT_DIRS = ['memory', '.principles/modes', 'memory/sub', '.principles/modes/x'];
const FILES = ['a.ts', 'b.ts', 'c.md', 'd.json'];
const OUTCOMES = ['success', 'failure', 'unknown', 'blocked'] as const;

const okArb = (dirs: readonly string[]): fc.Arbitrary<OkTarget> => fc.record({
  kind: fc.constant('ok' as const),
  dir: fc.constantFrom(...dirs),
  file: fc.constantFrom(...FILES),
  upper: fc.boolean(),
  form: fc.constantFrom<Form>('rel', 'dot', 'abs', 'absBack', 'absLowerDrive'),
});
const unprovArb: fc.Arbitrary<UnprovTarget> = fc.oneof(
  fc.constantFrom(...FILES).map((f) => ({ kind: 'unprov' as const, raw: `<path:${f}>` })),
  fc.constantFrom('src/cut', 'memory/cut', 'lib/x').map((p) => ({ kind: 'unprov' as const, raw: `${p}___TRUNCATED___ts` })),
);
const anyTargetArb: fc.Arbitrary<Target> = fc.oneof(
  { weight: 4, arbitrary: okArb(NON_EXEMPT_DIRS) },
  { weight: 2, arbitrary: okArb(EXEMPT_DIRS) },
  { weight: 1, arbitrary: unprovArb },
);
const writeToolArb = fc.constantFrom<'Write' | 'apply_patch'>('Write', 'apply_patch');

const rowArb: fc.Arbitrary<RowSpec> = fc.oneof(
  { weight: 5, arbitrary: fc.record({
    tool: fc.constant<'Write'>('Write'), outcome: fc.constantFrom(...OUTCOMES), targets: anyTargetArb.map((t) => [t]),
  }) },
  { weight: 3, arbitrary: fc.record({
    tool: fc.constant<'apply_patch'>('apply_patch'), outcome: fc.constantFrom(...OUTCOMES),
    targets: fc.array(anyTargetArb, { minLength: 1, maxLength: 4 }),
  }) },
  { weight: 2, arbitrary: fc.record({
    tool: fc.constantFrom<'Bash' | 'Read'>('Bash', 'Read'), outcome: fc.constantFrom(...OUTCOMES),
    targets: fc.array(anyTargetArb, { minLength: 1, maxLength: 2 }),
  }) },
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  platform: fc.constantFrom<Platform>('linux', 'win32'),
  rows: fc.array(rowArb, { maxLength: 130 }),
  current: fc.array(anyTargetArb, { maxLength: 4 }),
});

// ---------- rendering ----------
function render(t: Target, platform: Platform): string {
  if (t.kind === 'unprov') return t.raw;
  const rel = `${t.dir}/${t.file}`;
  const cased = t.upper ? rel.toUpperCase() : rel;
  // Backslash and drive forms only mean something on win32; fall back to a plain form on linux.
  const form: Form = platform === 'linux' && (t.form === 'absBack' || t.form === 'absLowerDrive') ? 'abs' : t.form;
  switch (form) {
    case 'rel': return cased;
    case 'dot': return `./${cased}`;
    case 'abs': return platform === 'win32' ? `C:/Proj/${cased}` : `/proj/${cased}`;
    case 'absBack': return `C:\\Proj\\${cased.replace(/\//g, '\\')}`;
    case 'absLowerDrive': return `c:/proj/${cased}`;
  }
}
function toRow(spec: RowSpec, id: number, platform: Platform): SessionWriteRow {
  const rendered = spec.targets.map((t) => render(t, platform));
  const params = spec.tool === 'apply_patch'
    ? { command: `*** Begin Patch\n${rendered.map((p) => `*** Update File: ${p}\n@@\n-a\n+b`).join('\n')}\n*** End Patch` }
    : spec.tool === 'Bash' ? { command: 'echo hi', file_path: rendered[0] }
    : { file_path: rendered[0] };
  return { id, toolName: spec.tool, outcome: spec.outcome, paramsJson: JSON.stringify(params) };
}

// ---------- naive reference model ----------
function refKey(t: OkTarget, platform: Platform): string {
  const rel = `${t.dir}/${t.file}`;
  return platform === 'win32' ? rel.toLowerCase() : (t.upper ? rel.toUpperCase() : rel);
}
function refExempt(key: string): boolean {
  return key === 'memory' || key.startsWith('memory/') || key === '.principles/modes' || key.startsWith('.principles/modes/');
}
function refSet(s: Scenario): Set<string> {
  const keys = new Set<string>();
  const addTarget = (t: Target): void => {
    if (t.kind !== 'ok') return;
    const key = refKey(t, s.platform);
    if (!refExempt(key)) keys.add(key);
  };
  for (const row of s.rows) {
    if (row.tool !== 'Write' && row.tool !== 'apply_patch') continue;
    if (row.outcome === 'blocked') continue;
    row.targets.forEach(addTarget);
  }
  s.current.forEach(addTarget);
  return keys;
}

function run(s: Scenario): ReturnType<typeof computeSessionWriteTargets> {
  const rows = s.rows.map((spec, i) => toRow(spec, i + 1, s.platform));
  return computeSessionWriteTargets({
    readSessionWriteRows: () => rows,
    sessionId: 's1',
    beforeKey: 'k',
    currentTargets: s.current.map((t) => render(t, s.platform)),
    exemptPrefixes: EXEMPT_PREFIXES,
    toolSemantics,
    projectRoot: ROOTS[s.platform],
    platform: s.platform,
  });
}
function bound(s: Scenario): number {
  const result = run(s);
  if (result.status !== 'available') throw new Error(`unavailable: ${result.reason}`);
  return result.lowerBound;
}
const withRows = (s: Scenario, extra: RowSpec[]): Scenario => ({ ...s, rows: [...s.rows, ...extra] });
const opts = { numRuns: NUM_RUNS };

describe('Property 1: session write count equals the reference model', () => {
  it('Property 1: lowerBound equals the reference set size and result is available', () => {
    fc.assert(fc.property(scenarioArb, (s) => {
      const result = run(s);
      expect(result.status).toBe('available');
      if (result.status === 'available') {
        expect(result.lowerBound).toBe(refSet(s).size);
        expect(result.includesCurrent).toBe(true);
      }
    }), opts);
  });

  it('Property 1(a): adding blocked rows never changes lowerBound', () => {
    fc.assert(fc.property(
      scenarioArb,
      fc.array(fc.record({
        tool: writeToolArb, outcome: fc.constant('blocked'), targets: fc.array(okArb(NON_EXEMPT_DIRS), { minLength: 1, maxLength: 3 }),
      }), { minLength: 1, maxLength: 6 }),
      (s, extra) => {
        const normalized = extra.map((r) => (r.tool === 'Write' ? { ...r, targets: r.targets.slice(0, 1) } : r));
        expect(bound(withRows(s, normalized))).toBe(bound(s));
      },
    ), opts);
  });

  it('Property 1(b): adding exempt-path write rows never changes lowerBound', () => {
    fc.assert(fc.property(
      scenarioArb,
      fc.array(fc.record({
        tool: writeToolArb, outcome: fc.constantFrom('success', 'failure', 'unknown'),
        targets: fc.array(okArb(EXEMPT_DIRS), { minLength: 1, maxLength: 3 }),
      }), { minLength: 1, maxLength: 6 }),
      (s, extra) => {
        const normalized = extra.map((r) => (r.tool === 'Write' ? { ...r, targets: r.targets.slice(0, 1) } : r));
        // On linux an upper-cased exempt dir is a different (non-exempt) path, so pin case there.
        const pinned = normalized.map((r) => ({
          ...r, targets: r.targets.map((t) => (t.kind === 'ok' ? { ...t, upper: false } : t)),
        }));
        expect(bound(withRows(s, pinned))).toBe(bound(s));
      },
    ), opts);
  });

  it('Property 1(c): adding unprovable-directory rows never changes lowerBound', () => {
    fc.assert(fc.property(
      scenarioArb,
      fc.array(fc.record({
        tool: writeToolArb, outcome: fc.constantFrom('success', 'failure', 'unknown'),
        targets: fc.array(unprovArb, { minLength: 1, maxLength: 3 }),
      }), { minLength: 1, maxLength: 6 }),
      (s, extra) => {
        const normalized = extra.map((r) => (r.tool === 'Write' ? { ...r, targets: r.targets.slice(0, 1) } : r));
        expect(bound(withRows(s, normalized))).toBe(bound(s));
      },
    ), opts);
  });

  it('Property 1(d): a fresh provable success write adds exactly 1; repeating an existing target adds 0', () => {
    fc.assert(fc.property(scenarioArb, okArb(NON_EXEMPT_DIRS), writeToolArb, (s, target, tool) => {
      const existing = refSet(s);
      const key = refKey(target, s.platform);
      const row: RowSpec = { tool, outcome: 'success', targets: [target] };
      const before = bound(s);
      expect(before).toBe(existing.size);
      const after = bound(withRows(s, [row]));
      expect(after).toBe(existing.has(key) ? before : before + 1);
      // Adding the same target again (any form) changes nothing.
      expect(bound(withRows(s, [row, { ...row, targets: [{ ...target, form: 'rel' }] }]))).toBe(after);
    }), opts);
    // Explicit guarantee that the +1 branch is exercised.
    const fresh: OkTarget = { kind: 'ok', dir: 'src', file: 'fresh.ts', upper: false, form: 'abs' };
    const base: Scenario = { platform: 'linux', rows: [], current: [] };
    expect(bound(withRows(base, [{ tool: 'Write', outcome: 'success', targets: [fresh] }]))).toBe(1);
  });

  it('Property 1: a throwing reader yields unavailable with a non-empty reason of at most 300 chars', () => {
    fc.assert(fc.property(fc.string({ maxLength: 800 }), fc.constantFrom<Platform>('linux', 'win32'), (message, platform) => {
      const result = computeSessionWriteTargets({
        readSessionWriteRows: () => { throw new Error(message); },
        sessionId: 's1', beforeKey: 'k', currentTargets: [], exemptPrefixes: EXEMPT_PREFIXES,
        toolSemantics, projectRoot: ROOTS[platform], platform,
      });
      expect(result.status).toBe('unavailable');
      if (result.status === 'unavailable') {
        expect(result.reason.length).toBeGreaterThan(0);
        expect(result.reason.length).toBeLessThanOrEqual(300);
      }
    }), opts);
  });
});
