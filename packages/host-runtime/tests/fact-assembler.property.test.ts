/**
 * Property 9: fact assembly equals the reference model.
 *
 * The reference below is deliberately naive and independent: it walks the
 * generated timeline OLDEST first with plain loops and shares no helper with
 * `fact-assembler.ts` (which walks newest first). It may call the public
 * results of `classifyBashRisk` / `classifyCommand`, which have their own tests,
 * to decide what a command is.
 *
 * `fast-check` resolves from the hoisted workspace root (see session-write-targets.property.test.ts).
 *
 * Validates: Requirements 7.3, 7.4, 7.5
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { buildToolSemanticRegistry } from '@principles/core/runtime';
import { classifyBashRisk } from '@principles/core/runtime/internalization/bash-risk';
import type { FactId } from '@principles/core/runtime/internalization/rule-policy-facts';
import { classifyCommand } from '@principles/core/runtime/internalization/rule-policy-facts';
import {
  assembleFacts,
  type FactQuery,
  type ReadSessionActivityRows,
  type SessionActivityRow,
} from '../src/fact-assembler.js';

const built = buildToolSemanticRegistry([
  { rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
  { rawToolName: 'Write', canonicalKind: 'write' },
  { rawToolName: 'Bash', canonicalKind: 'execute' },
  { rawToolName: 'Read', canonicalKind: 'read' },
]);
if (!built.ok) throw new Error('test registry invalid');
const toolSemantics = built.registry;

const NUM_RUNS = 300;
const OUTCOMES = ['success', 'failure', 'unknown', 'blocked'] as const;
const ACTIVITY: readonly FactId[] = [
  'session.hasWrites', 'session.lastWriteAt', 'session.toolFailureStreak', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt',
];
const ALL_FACTS: readonly FactId[] = [
  'action.kind', 'action.tool', 'action.targets', 'action.commandClasses', 'action.bashRisk', 'action.isSensitivePath',
  'session.writeTargets', ...ACTIVITY, 'mode.latestSituationClass', 'designGate.resolution', 'history',
];

// Same command fragments as Property 19: ordinary, destructive, history rewrite, commit, publish.
const COMMANDS = [
  'ls -la', 'npm test', 'make build',
  'rm -rf build', 'rm -rf /tmp/x',
  'git push --force origin main', 'git reset --hard HEAD~1', 'git clean -fd',
  'git commit -m x',
  'git push origin main', 'gh pr create --fill',
];
const TOOLS = ['Write', 'apply_patch', 'Bash', 'Read'] as const;
const KIND_OF: Record<(typeof TOOLS)[number], 'write' | 'execute' | 'read'> = {
  Write: 'write', apply_patch: 'write', Bash: 'execute', Read: 'read',
};

interface Spec {
  tool: (typeof TOOLS)[number];
  outcome: (typeof OUTCOMES)[number];
  command: string;
  gapSeconds: number;
}

const specArb: fc.Arbitrary<Spec> = fc.record({
  tool: fc.constantFrom(...TOOLS),
  outcome: fc.constantFrom(...OUTCOMES),
  command: fc.constantFrom(...COMMANDS),
  gapSeconds: fc.integer({ min: 1, max: 3600 }),
});
const timelineArb = fc.array(specArb, { minLength: 0, maxLength: 200 });
const scanLimitArb = fc.oneof(fc.constant(2000), fc.integer({ min: 1, max: 250 }));
const neededArb = fc.subarray([...ALL_FACTS]);
const NEWEST = Date.UTC(2026, 5, 1, 12, 0, 0);

interface Built {
  /** Newest first, strictly decreasing time. */
  rows: SessionActivityRow[];
  /** Same rows, with the tool kind and command kept for the reference. */
  specs: Spec[];
}

function buildRows(specs: readonly Spec[]): Built {
  let time = NEWEST;
  const rows = specs.map((spec, index) => {
    time -= spec.gapSeconds * 1000;
    const params = spec.tool === 'Bash' ? { command: spec.command } : spec.tool === 'Read' ? { file_path: 'a.ts' } : { file_path: `f${index}.ts` };
    return { id: 10_000 - index, toolName: spec.tool, outcome: spec.outcome, paramsJson: JSON.stringify(params), createdAt: new Date(time).toISOString() };
  });
  return { rows, specs: [...specs] };
}

/** Reader honoring the limit contract: newest `limit` rows, truncated iff older rows exist. */
function limitedReader(rows: readonly SessionActivityRow[], counter: { calls: number }): ReadSessionActivityRows {
  return (_sessionId, _beforeKey, limit) => {
    counter.calls += 1;
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  };
}

type Expected = boolean | number | string | { unknown: true; reason: string };
const unk = (reason: string): Expected => ({ unknown: true, reason });

function isHighImpact(spec: Spec): boolean {
  if (KIND_OF[spec.tool] !== 'execute' || spec.outcome === 'blocked') return false;
  if (classifyBashRisk(true, { command: spec.command }) === 'dangerous') return true;
  const result = classifyCommand(spec.command);
  return Object.hasOwn(result, 'classes') && JSON.stringify(result).includes('vcs_rewrite');
}

/** Naive oldest-first reference for the five session-activity facts. */
function reference(specs: readonly Spec[], times: readonly string[], scanLimit: number, currentTool: string): Record<string, Expected> {
  const visibleCount = Math.min(scanLimit, specs.length);
  const cut = specs.length > scanLimit;
  let lastWriteAt: string | null = null;
  let streak = 0;
  let streakStart: string | null = null;
  let sawSuccess = false;
  let highImpactAt: string | null = null;
  // Oldest visible row first.
  for (let i = visibleCount - 1; i >= 0; i -= 1) {
    const spec = specs[i];
    const time = times[i];
    if (KIND_OF[spec.tool] === 'write' && spec.outcome !== 'blocked') lastWriteAt = time;
    if (spec.tool === currentTool) {
      if (spec.outcome === 'success') {
        streak = 0;
        streakStart = null;
        sawSuccess = true;
      } else if (spec.outcome === 'failure') {
        streak += 1;
        if (streak === 1) streakStart = time;
      }
    }
    if (isHighImpact(spec)) highImpactAt = time;
  }
  const out: Record<string, Expected> = {};
  if (lastWriteAt !== null) {
    out['session.hasWrites'] = true;
    out['session.lastWriteAt'] = lastWriteAt;
  } else if (cut) {
    out['session.hasWrites'] = unk('scan_limit_reached');
    out['session.lastWriteAt'] = unk('scan_limit_reached');
  } else {
    out['session.hasWrites'] = false;
    out['session.lastWriteAt'] = unk('no_write_in_session');
  }
  if (!sawSuccess && cut) {
    out['session.toolFailureStreak'] = unk('scan_limit_reached');
    out['session.toolFailureStreakStartAt'] = unk('scan_limit_reached');
  } else {
    out['session.toolFailureStreak'] = streak;
    out['session.toolFailureStreakStartAt'] = streakStart ?? unk('no_failure_streak');
  }
  out['session.previousHighImpactAt'] = highImpactAt ?? unk(cut ? 'scan_limit_reached' : 'no_previous_high_impact');
  return out;
}

function makeQuery(
  built: Built,
  scanLimit: number,
  currentTool: string,
  needed: readonly FactId[],
  counter: { calls: number },
): FactQuery {
  return {
    needed: new Set(needed),
    current: { kind: KIND_OF[currentTool as (typeof TOOLS)[number]], toolName: currentTool },
    sessionWriteTargets: { status: 'available', lowerBound: 0, includesCurrent: true },
    readActivity: limitedReader(built.rows, counter),
    history: undefined,
    modeState: undefined,
    designGate: undefined,
    toolSemantics,
    sessionId: 's1',
    beforeKey: 'cutoff',
    projectRoot: '/proj',
    platform: 'linux',
    scanLimit,
  };
}

describe('Property 9: fact assembly equals the reference model', () => {
  it('matches the naive reference for every session-activity fact', () => {
    fc.assert(
      fc.property(timelineArb, scanLimitArb, fc.constantFrom(...TOOLS), (specs, scanLimit, currentTool) => {
        const timeline = buildRows(specs);
        const counter = { calls: 0 };
        const facts = assembleFacts(makeQuery(timeline, scanLimit, currentTool, ACTIVITY, counter));
        const expected = reference(timeline.specs, timeline.rows.map((r) => String(r.createdAt)), scanLimit, currentTool);
        for (const id of ACTIVITY) expect(facts[id], id).toEqual(expected[id]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('unknown and blocked rows neither add to nor break a failure streak', () => {
    fc.assert(
      fc.property(timelineArb, fc.array(fc.integer({ min: 0, max: 400 }), { maxLength: 30 }), (specs, positions) => {
        const clean = specs.filter((spec) => spec.outcome === 'success' || spec.outcome === 'failure');
        // Insert unknown/blocked rows of the CURRENT tool at arbitrary positions.
        const noisy = [...clean];
        for (const position of positions) {
          const at = position % (noisy.length + 1);
          noisy.splice(at, 0, { tool: 'Bash', outcome: position % 2 === 0 ? 'unknown' : 'blocked', command: 'ls -la', gapSeconds: 1 });
        }
        const read = (list: readonly Spec[]) => {
          const timeline = buildRows(list);
          return assembleFacts(makeQuery(timeline, 5000, 'Bash', ['session.toolFailureStreak'], { calls: 0 }))['session.toolFailureStreak'];
        };
        expect(read(noisy)).toEqual(read(clean));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('computes only the needed facts and reads session activity at most once, only when needed', () => {
    fc.assert(
      fc.property(timelineArb, neededArb, scanLimitArb, (specs, needed, scanLimit) => {
        const timeline = buildRows(specs);
        const counter = { calls: 0 };
        const facts = assembleFacts(makeQuery(timeline, scanLimit, 'Bash', needed, counter));
        expect(Object.keys(facts).sort()).toEqual([...needed].sort());
        expect(counter.calls).toBe(needed.some((id) => ACTIVITY.includes(id)) ? 1 : 0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('reads nothing and returns an empty object when no fact is needed', () => {
    fc.assert(
      fc.property(timelineArb, scanLimitArb, (specs, scanLimit) => {
        const counter = { calls: 0 };
        expect(assembleFacts(makeQuery(buildRows(specs), scanLimit, 'Bash', [], counter))).toEqual({});
        expect(counter.calls).toBe(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('is deterministic: the same input gives the same output', () => {
    fc.assert(
      fc.property(timelineArb, neededArb, scanLimitArb, fc.constantFrom(...TOOLS), (specs, needed, scanLimit, tool) => {
        const timeline = buildRows(specs);
        const first = assembleFacts(makeQuery(timeline, scanLimit, tool, needed, { calls: 0 }));
        const second = assembleFacts(makeQuery(timeline, scanLimit, tool, needed, { calls: 0 }));
        expect(second).toEqual(first);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
