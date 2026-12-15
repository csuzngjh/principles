/**
 * Topology well-formedness (I4) and successor identity (I5) — SPEC-PD-FORMAL-VERIFICATION-002 §3.
 *
 * I4 is verified by exhaustive structural enumeration of the resolved edge sets.
 * I5 is verified by fast-check properties over deriveSuccessorTaskId, plus pinned
 * behavior for the correlationId-missing fallback (M0 reachability finding:
 * intake seeds always carry correlationId, so the fallback serves legacy rows).
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  CHANNEL_EDGES,
  DIAGNOSTICIAN_EDGES,
  isAcyclic,
  resolveChannelEdges,
  getAllowedSuccessors,
} from '../internalization-job-graph.js';
import { deriveSuccessorTaskId } from '../internalization-state-machine.js';
import { INTERNALIZATION_CHANNELS, PEER_RUNNER_KINDS } from '../peer-runner-contracts.js';

const PIPELINE_MODES = ['standard', 'full_chain', undefined] as const;

function reachableNodes(edges: readonly (readonly [string, string])[]): Set<string> {
  const adj = new Map<string, string[]>();
  for (const [from, to] of edges) {
    adj.set(from, [...(adj.get(from) ?? []), to]);
  }
  const seen = new Set<string>();
  const queue = ['dreamer'];
  while (queue.length > 0) {
    const node = queue.shift();
    if (node === undefined || seen.has(node)) continue;
    seen.add(node);
    for (const next of adj.get(node) ?? []) queue.push(next);
  }
  return seen;
}

describe('I4 — topology well-formedness, exhaustive per channel × pipelineMode', () => {
  for (const channel of INTERNALIZATION_CHANNELS) {
    for (const pipelineMode of PIPELINE_MODES) {
      it(`${channel} / ${String(pipelineMode)}: acyclic, single entry/terminal, fully reachable`, () => {
        const edges = resolveChannelEdges(channel, pipelineMode);
        expect(isAcyclic(edges)).toBe(true);

        const nodes = new Set<string>();
        const hasIncoming = new Set<string>();
        const hasOutgoing = new Set<string>();
        for (const [from, to] of edges) {
          nodes.add(from);
          nodes.add(to);
          hasOutgoing.add(from);
          hasIncoming.add(to);
        }
        // single entry: dreamer is the only node without incoming edges
        const entries = [...nodes].filter((n) => !hasIncoming.has(n));
        expect(entries).toEqual(['dreamer']);
        // single terminal: rollout_reviewer is the only node without outgoing edges
        const terminals = [...nodes].filter((n) => !hasOutgoing.has(n));
        expect(terminals).toEqual(['rollout_reviewer']);
        // every node reachable from the entry
        const reached = reachableNodes(edges);
        expect([...nodes].sort()).toEqual([...reached].sort());
      });
    }
  }

  it('standard-mode prompt/defer_archive never route through artificer or evaluator', () => {
    for (const channel of ['prompt', 'defer_archive'] as const) {
      const edges = resolveChannelEdges(channel, 'standard');
      const kinds = new Set(edges.flatMap(([from, to]) => [from, to]));
      expect(kinds.has('artificer')).toBe(false);
      expect(kinds.has('evaluator')).toBe(false);
      // and the principle-semantic shortcut exists
      expect(edges).toContainEqual(['scribe', 'rollout_reviewer']);
    }
  });

  it('standard-mode code_tool_hook/skill keep the full chain byte-identical', () => {
    for (const channel of ['code_tool_hook', 'skill'] as const) {
      const edges = resolveChannelEdges(channel, 'standard');
      expect(edges).toEqual(CHANNEL_EDGES[channel]);
      const kinds = new Set(edges.flatMap(([from, to]) => [from, to]));
      for (const kind of PEER_RUNNER_KINDS) expect(kinds.has(kind)).toBe(true);
    }
  });

  it('diagnostician edges form exactly the 3-stage chain', () => {
    expect(DIAGNOSTICIAN_EDGES).toEqual([
      ['diag_rootcause', 'diag_distiller'],
      ['diag_distiller', 'diag_router'],
    ]);
    expect(isAcyclic(DIAGNOSTICIAN_EDGES)).toBe(true);
  });

  it('full_chain mode resolves to the full graph for every channel', () => {
    const full = resolveChannelEdges(undefined, undefined);
    for (const channel of INTERNALIZATION_CHANNELS) {
      expect(resolveChannelEdges(channel, 'full_chain')).toEqual(full);
    }
  });

  it('terminal invariant: rollout_reviewer has no successor in any scope', () => {
    for (const channel of INTERNALIZATION_CHANNELS) {
      for (const pipelineMode of PIPELINE_MODES) {
        expect(getAllowedSuccessors('rollout_reviewer', channel, pipelineMode)).toEqual([]);
      }
    }
  });
});

// ── I5 — successor identity ──────────────────────────────────────────────────

const CHANNEL_ARBITRARY = fc.constantFrom(...INTERNALIZATION_CHANNELS);
const ROOT_ARBITRARY = fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-_'), minLength: 1, maxLength: 24 });
const KIND_ARBITRARY = fc.constantFrom(...PEER_RUNNER_KINDS);

describe('I5 — deriveSuccessorTaskId identity properties', () => {
  it('deterministic: same inputs produce the same id', () => {
    fc.assert(
      fc.property(KIND_ARBITRARY, ROOT_ARBITRARY, CHANNEL_ARBITRARY, (kind, root, channel) => {
        const proposal = { taskKind: kind, correlationId: root, channel };
        expect(deriveSuccessorTaskId(proposal, 'any-source')).toBe(deriveSuccessorTaskId(proposal, 'any-source'));
      }),
    );
  });

  it('with channel present: id has exactly one trailing channel suffix and round-trips (kind, root, channel)', () => {
    fc.assert(
      fc.property(KIND_ARBITRARY, ROOT_ARBITRARY, CHANNEL_ARBITRARY, (kind, root, channel) => {
        const id = deriveSuccessorTaskId({ taskKind: kind, correlationId: root, channel }, 'any-source');
        expect(id.endsWith(`-${channel}`)).toBe(true);
        expect(id.startsWith(`${kind}-`)).toBe(true);
        // round-trip: stripping the unambiguous prefix/suffix recovers the root —
        // kinds and channels contain no '-', so the parse is unique
        const withoutKind = id.slice(kind.length + 1);
        const recoveredRoot = withoutKind.slice(0, withoutKind.length - channel.length - 1);
        expect(recoveredRoot).toBe(root);
      }),
    );
  });

  it('with channel present: distinct (kind, root, channel) triples never collide', () => {
    const triple = fc.tuple(KIND_ARBITRARY, ROOT_ARBITRARY, CHANNEL_ARBITRARY);
    fc.assert(
      fc.property(triple, triple, ([kindA, rootA, channelA], [kindB, rootB, channelB]) => {
        const idA = deriveSuccessorTaskId({ taskKind: kindA, correlationId: rootA, channel: channelA }, 'src');
        const idB = deriveSuccessorTaskId({ taskKind: kindB, correlationId: rootB, channel: channelB }, 'src');
        const sameTriple = kindA === kindB && rootA === rootB && channelA === channelB;
        expect(idA === idB).toBe(sameTriple);
      }),
      { numRuns: 800 },
    );
  });

  it('channel suffix never accumulates across hops when correlationId is present', () => {
    fc.assert(
      fc.property(fc.tuple(KIND_ARBITRARY, ROOT_ARBITRARY, CHANNEL_ARBITRARY, KIND_ARBITRARY), ([kindA, root, channel, kindB]) => {
        const first = deriveSuccessorTaskId({ taskKind: kindA, correlationId: root, channel }, 'seed');
        const second = deriveSuccessorTaskId({ taskKind: kindB, correlationId: root, channel }, first);
        // the channel segment appears exactly once at the tail of each id
        const occurrences = (second.match(new RegExp(`-${channel}`, 'g')) ?? []).length;
        // root may itself contain the channel-like substring, so compare against the
        // count in the root-independent part: exactly one suffix occurrence beyond root content
        const rootOccurrences = (root.match(new RegExp(`-${channel}`, 'g')) ?? []).length;
        expect(occurrences - rootOccurrences).toBe(1);
      }),
    );
  });

  it('pinned fallback: correlationId missing strips one trailing channel suffix from the source id', () => {
    // M0 reachability finding: intake seeds carry correlationId, so this fallback
    // serves legacy rows. Pinned as current behavior per SPEC §3 I5.
    const id = deriveSuccessorTaskId({ taskKind: 'philosopher', channel: 'prompt' }, 'dreamer-cand-1-prompt');
    expect(id).toBe('philosopher-dreamer-cand-1-prompt');
  });

  it('pinned fallback: without correlationId and without channel, no channel segment is emitted', () => {
    const id = deriveSuccessorTaskId({ taskKind: 'philosopher' }, 'dreamer-cand-1');
    expect(id).toBe('philosopher-dreamer-cand-1');
    expect(id.endsWith('-undefined')).toBe(false);
  });
});
