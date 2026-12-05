/**
 * Property 18 (host half): `unknown` outcome rows never make the history
 * window unavailable, and never alter anything but the outcome field.
 *
 * `fast-check` is not declared in host-runtime's package.json; it resolves from
 * the hoisted workspace root (declared by @principles/core). No dependency added.
 *
 * Validates: Requirements 16.2
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { buildToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import type { RuleHostContextRow } from '@principles/core/trajectory-types';
import { assembleBehaviorHistory } from '../src/behavior-history.js';

const registryResult = buildToolSemanticRegistry([
  { rawToolName: 'Read', canonicalKind: 'read' },
  { rawToolName: 'Grep', canonicalKind: 'search' },
  { rawToolName: 'Write', canonicalKind: 'write' },
  { rawToolName: 'Bash', canonicalKind: 'execute' },
  { rawToolName: 'Task', canonicalKind: 'agent' },
  { rawToolName: 'Mystery', canonicalKind: 'other' },
]);
if (!registryResult.ok) throw new Error(registryResult.errors.join('; '));
const options = { projectDir: '/work/project', toolSemantics: registryResult.registry };

const NUM_RUNS = 200;
const VALID = ['success', 'failure', 'blocked', 'unknown'] as const;

const fileArb = fc.constantFrom('src/a.ts', 'src/b.ts', 'docs/readme.md', 'lib/x/y.ts', '/work/project/abs.ts');
const rowSpecArb = fc.oneof(
  fileArb.map((f) => ({ toolName: 'Read', params: { file_path: f } })),
  fileArb.map((f) => ({ toolName: 'Grep', params: { pattern: 'x', path: f } })),
  fileArb.map((f) => ({ toolName: 'Write', params: { file_path: f, content: 'c' } })),
  fc.constantFrom('ls', 'echo hi', 'npm test').map((c) => ({ toolName: 'Bash', params: { command: c } })),
  fc.constant({ toolName: 'Task', params: { description: 'd' } }),
  fc.constant({ toolName: 'Mystery', params: {} }),
);

const rowsArb = fc.array(
  fc.record({ spec: rowSpecArb, outcome: fc.constantFrom(...VALID) }),
  { minLength: 0, maxLength: 60 },
);

function toRows(items: ReadonlyArray<{ spec: { toolName: string; params: Record<string, unknown> }; outcome: string }>): RuleHostContextRow[] {
  return items.map((it, i) => ({
    id: i + 1,
    toolName: it.spec.toolName,
    outcome: it.outcome as RuleHostContextRow['outcome'],
    paramsJson: JSON.stringify(it.spec.params),
  }));
}

describe('Property 18: unknown outcome rows keep history available', () => {
  // Validates: Requirements 16.2
  it('Property 18b: any valid-outcome sequence assembles as available, and swapping a row to unknown changes only that outcome', () => {
    fc.assert(
      fc.property(
        rowsArb,
        fc.array(fc.boolean(), { minLength: 60, maxLength: 60 }),
        fc.boolean(),
        (items, mask, truncated) => {
          const base = assembleBehaviorHistory(toRows(items), truncated, options);
          expect(base.status).toBe('available');
          expect(base.calls).toHaveLength(items.length);

          const swapped = assembleBehaviorHistory(
            toRows(items.map((it, i) => (mask[i] ? { ...it, outcome: 'unknown' } : it))),
            truncated,
            options,
          );
          expect(swapped.status).toBe('available');
          expect(swapped.truncated).toBe(base.truncated);
          expect(swapped.calls).toHaveLength(base.calls.length);
          swapped.calls.forEach((call, i) => {
            expect(call.outcome).toBe(mask[i] ? 'unknown' : base.calls[i].outcome);
            const { outcome: _a, ...restSwapped } = call;
            const { outcome: _b, ...restBase } = base.calls[i];
            expect(restSwapped).toEqual(restBase);
          });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  // Negative control: invalid outcome values still make the window unavailable.
  it('Property 18 (negative control): an outcome outside success/failure/blocked/unknown is unavailable with a reason', () => {
    const invalidOutcomeArb = fc.string().filter((s) => !(VALID as readonly string[]).includes(s));
    fc.assert(
      fc.property(rowsArb, fc.nat(), invalidOutcomeArb, (items, pos, bad) => {
        const rows = toRows([...items, { spec: { toolName: 'Read', params: { file_path: 'a.ts' } }, outcome: 'success' }]);
        const idx = pos % rows.length;
        rows[idx] = { ...rows[idx], outcome: bad as RuleHostContextRow['outcome'] };
        const history = assembleBehaviorHistory(rows, false, options);
        expect(history.status).toBe('unavailable');
        expect(typeof history.unavailableReason).toBe('string');
        expect(history.unavailableReason?.length ?? 0).toBeGreaterThan(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
