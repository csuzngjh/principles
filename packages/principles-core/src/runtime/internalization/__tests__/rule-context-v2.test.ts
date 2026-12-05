/**
 * PRI-480 — Phase 1 Core ABI tests (rule-context-v2.ts)
 *
 * Strict TDD: this file was written BEFORE the implementation. It pins
 * the public surface (types, sentinel, canonicalize, validators,
 * computeBehaviorFacts) and the critical invariants from spec §4 +
 * the ticket acceptance criteria (sections B–D, G).
 *
 * ERR coverage:
 *   - ERR-001 (unknown validation): every validator is fed hostile
 *     primitives (null, arrays, wrong types) and must reject them.
 *   - ERR-076 (structural validation): prototype-pollution keys
 *     (__proto__, constructor, prototype) are rejected by structure,
 *     independent of the host realm's prototype.
 *   - ERR-024 (real consumption): validators are exercised directly,
 *     not through a wrapper that hides failures.
 */
import { describe, it, expect } from 'vitest';
import {
  canonicalizeToolKind,
  validateRuleToolCallRecord,
  validateRuleHistoryWindow,
  validateRuleBehaviorFacts,
  validateRuleContextV2,
  computeBehaviorFacts,
  computeConservativeBehaviorFacts,
  UNAVAILABLE_RULE_CONTEXT,
} from '../rule-context-v2.js';
import type {
  RuleContextV2,
  RuleHistoryWindow,
  RuleToolCallRecord,
  RuleBehaviorFacts,
  CanonicalKind,
  EvidenceState,
} from '../rule-context-v2.js';

// ── helpers ───────────────────────────────────────────────────────────────

function makeCall(overrides: Partial<RuleToolCallRecord> = {}): RuleToolCallRecord {
  return {
    sequenceId: 1,
    toolName: 'read',
    canonicalKind: 'read',
    normalizedPath: 'src/a.ts',
    paramsSummary: {},
    outcome: 'success',
    targetEvidence: 'structured_path',
    ...overrides,
  };
}

function makeAvailableWindow(calls: RuleToolCallRecord[] = []): RuleHistoryWindow {
  return {
    status: 'available',
    truncated: false,
    calls,
  };
}

// ── A. canonicalizeToolKind — 20-case static alias table (spec §4.4) ───────

describe('PRI-480 canonicalizeToolKind — static alias table', () => {
  const cases: readonly [unknown, CanonicalKind][] = [
    ['read', 'read'],
    ['read_file', 'read'],
    ['read_many_files', 'read'],
    ['grep', 'search'],
    ['grep_search', 'search'],
    ['search_file_content', 'search'],
    ['glob', 'search'],
    ['write', 'write'],
    ['write_file', 'write'],
    ['edit', 'write'],
    ['edit_file', 'write'],
    ['replace', 'write'],
    ['apply_patch', 'write'],
    ['bash', 'execute'],
    ['exec', 'execute'],
    ['execute', 'execute'],
    ['run_shell_command', 'execute'],
    ['sessions_spawn', 'agent'],
    ['', 'other'],
    ['some_unknown_tool_xyz', 'other'],
  ];

  // PRI-891: the self-referential `expect(cases).toHaveLength(20)` it was
  // removed — it asserted the test's own fixture array, not the SUT. The
  // per-case mappings below execute the real canonicalizeToolKind contract.

  for (const [input, expected] of cases) {
    it(`canonicalizeToolKind(${JSON.stringify(input)}) → '${expected}'`, () => {
      expect(canonicalizeToolKind(input)).toBe(expected);
    });
  }

  it('returns "other" for non-string inputs (ERR-001: no as bypass)', () => {
    expect(canonicalizeToolKind(null)).toBe('other');
    expect(canonicalizeToolKind(undefined)).toBe('other');
    expect(canonicalizeToolKind(123)).toBe('other');
    expect(canonicalizeToolKind({ name: 'read' })).toBe('other');
    expect(canonicalizeToolKind(['read'])).toBe('other');
  });

  it('returns "other" for inherited Object.prototype keys (ERR-076: no inherited-key leakage from TOOL_ALIAS)', () => {
    expect(canonicalizeToolKind('__proto__')).toBe('other');
    expect(canonicalizeToolKind('constructor')).toBe('other');
    expect(canonicalizeToolKind('toString')).toBe('other');
    expect(canonicalizeToolKind('hasOwnProperty')).toBe('other');
    expect(canonicalizeToolKind('valueOf')).toBe('other');
  });
});

// ── B. UNAVAILABLE_RULE_CONTEXT sentinel ─────────────────────────────────

describe('PRI-480 UNAVAILABLE_RULE_CONTEXT sentinel', () => {
  it('has version=2', () => {
    expect(UNAVAILABLE_RULE_CONTEXT.version).toBe(2);
  });

  it('declares history.status="unavailable"', () => {
    expect(UNAVAILABLE_RULE_CONTEXT.history.status).toBe('unavailable');
  });

  it('declares facts.priorReadOfTarget="unknown" (unavailable invariant)', () => {
    expect(UNAVAILABLE_RULE_CONTEXT.facts.priorReadOfTarget).toBe('unknown');
  });

  it('nulls every fact count when history is unavailable', () => {
    const f = UNAVAILABLE_RULE_CONTEXT.facts;
    expect(f.readCount).toBeNull();
    expect(f.writeCount).toBeNull();
    expect(f.uniqueWritePathCount).toBeNull();
    expect(f.sameActionBlockCount).toBeNull();
  });

  it('has empty calls array (no fabricated history)', () => {
    expect(UNAVAILABLE_RULE_CONTEXT.history.calls).toEqual([]);
  });

  it('is frozen (Object.isFrozen)', () => {
    expect(Object.isFrozen(UNAVAILABLE_RULE_CONTEXT)).toBe(true);
  });

  it('is a valid RuleContextV2 per the canonical validator (self-consistency)', () => {
    const result = validateRuleContextV2(UNAVAILABLE_RULE_CONTEXT);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

// ── C. validateRuleToolCallRecord — ERR-001 + ERR-076 ─────────────────────

describe('PRI-480 validateRuleToolCallRecord', () => {
  it('accepts a well-formed record', () => {
    expect(validateRuleToolCallRecord(makeCall()).valid).toBe(true);
  });

  it('accepts a record with normalizedPath=null', () => {
    expect(validateRuleToolCallRecord(makeCall({ normalizedPath: null })).valid).toBe(true);
  });

  it('rejects non-object primitives (ERR-001)', () => {
    expect(validateRuleToolCallRecord(null).valid).toBe(false);
    expect(validateRuleToolCallRecord('read').valid).toBe(false);
    expect(validateRuleToolCallRecord(42).valid).toBe(false);
  });

  it('rejects arrays (ERR-001)', () => {
    expect(validateRuleToolCallRecord([]).valid).toBe(false);
  });

  it('rejects missing sequenceId', () => {
    const { sequenceId: _omit, ...rest } = makeCall();
    void _omit;
    expect(validateRuleToolCallRecord(rest).valid).toBe(false);
  });

  it('rejects non-number sequenceId', () => {
    expect(validateRuleToolCallRecord(makeCall({ sequenceId: '1' as unknown as number })).valid).toBe(false);
  });

  it('rejects missing toolName', () => {
    const { toolName: _omit, ...rest } = makeCall();
    void _omit;
    expect(validateRuleToolCallRecord(rest).valid).toBe(false);
  });

  it('rejects empty-string toolName', () => {
    expect(validateRuleToolCallRecord(makeCall({ toolName: '' })).valid).toBe(false);
  });

  it('rejects invalid canonicalKind enum', () => {
    expect(
      validateRuleToolCallRecord(makeCall({ canonicalKind: 'fetch' as unknown as CanonicalKind })).valid,
    ).toBe(false);
  });

  it('rejects non-object normalizedPath', () => {
    expect(
      validateRuleToolCallRecord(makeCall({ normalizedPath: 42 as unknown as string })).valid,
    ).toBe(false);
  });

  it('rejects paramsSummary that is not a plain object', () => {
    expect(
      validateRuleToolCallRecord(makeCall({ paramsSummary: [] as unknown as Record<string, unknown> })).valid,
    ).toBe(false);
    expect(
      validateRuleToolCallRecord(makeCall({ paramsSummary: null as unknown as Record<string, unknown> })).valid,
    ).toBe(false);
  });

  it('rejects invalid outcome enum', () => {
    expect(
      validateRuleToolCallRecord(makeCall({ outcome: 'pending' as unknown as RuleToolCallRecord['outcome'] })).valid,
    ).toBe(false);
  });

  it('accepts outcome unknown as a legitimate persisted value', () => {
    expect(validateRuleToolCallRecord(makeCall({ outcome: 'unknown' })).valid).toBe(true);
  });

  it.each(['distinct_from_current', 'unproven'] as const)(
    'accepts optional closed-set callIdentityRelation %s',
    (relation) => {
      expect(validateRuleToolCallRecord(makeCall({ callIdentityRelation: relation })).valid).toBe(true);
    },
  );

  it.each([
    'structured_path',
    'heuristic_path',
    'synthetic_tool_label',
    'opaque_command',
    'no_target',
    'unproven',
  ] as const)('accepts optional closed-set targetEvidence %s', (evidence) => {
    expect(validateRuleToolCallRecord(makeCall({ targetEvidence: evidence })).valid).toBe(true);
  });

  it('rejects invalid optional evidence enums without rejecting their absence (backward compatibility)', () => {
    expect(validateRuleToolCallRecord(makeCall()).valid).toBe(true);
    expect(validateRuleToolCallRecord(makeCall({
      callIdentityRelation: 'different' as unknown as RuleToolCallRecord['callIdentityRelation'],
    })).valid).toBe(false);
    expect(validateRuleToolCallRecord(makeCall({
      targetEvidence: 'same_file' as unknown as RuleToolCallRecord['targetEvidence'],
    })).valid).toBe(false);
  });

  it.each(['toolUseId', 'tool_use_id', 'toolCallId', 'call_id', 'turnId', 'run_id'] as const)(
    'rejects raw host identity key %s on the RuleCode-facing record',
    (key) => {
      const record = { ...makeCall(), [key]: 'host-raw-id' };
      const validation = validateRuleToolCallRecord(record);
      expect(validation.valid).toBe(false);
      expect(validation.errors.join('\n')).toContain('must not be exposed');
    },
  );

  it.each(['__proto__', 'constructor', 'prototype'] as const)(
    'rejects prototype-pollution own key %s (ERR-076)',
    (key) => {
      const hostile = makeCall();
      Object.defineProperty(hostile, key, {
        value: 42,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(validateRuleToolCallRecord(hostile).valid).toBe(false);
    },
  );
});

// ── D. validateRuleHistoryWindow ──────────────────────────────────────────

describe('PRI-480 validateRuleHistoryWindow', () => {
  it('accepts a valid available window', () => {
    expect(validateRuleHistoryWindow(makeAvailableWindow()).valid).toBe(true);
  });

  it('accepts a valid unavailable window with unavailableReason', () => {
    expect(
      validateRuleHistoryWindow({
        status: 'unavailable',
        unavailableReason: 'db locked',
        truncated: false,
        calls: [],
      }).valid,
    ).toBe(true);
  });

  it('rejects invalid status enum', () => {
    expect(
      validateRuleHistoryWindow({ status: 'pending', truncated: false, calls: [] })
        .valid,
    ).toBe(false);
  });

  it('rejects non-boolean truncated', () => {
    expect(
      validateRuleHistoryWindow({ status: 'available', truncated: 'no', calls: [] })
        .valid,
    ).toBe(false);
  });

  it('rejects non-array calls', () => {
    expect(
      validateRuleHistoryWindow({ status: 'available', truncated: false, calls: {} })
        .valid,
    ).toBe(false);
  });

  it('rejects when any call element is invalid', () => {
    const window = makeAvailableWindow([
      makeCall(),
      { sequenceId: 'bad' } as unknown as RuleToolCallRecord,
    ]);
    expect(validateRuleHistoryWindow(window).valid).toBe(false);
  });
});

// ── E. validateRuleBehaviorFacts ──────────────────────────────────────────

describe('PRI-480 validateRuleBehaviorFacts', () => {
  function makeFacts(overrides: Partial<RuleBehaviorFacts> = {}): RuleBehaviorFacts {
    return {
      priorReadOfTarget: 'yes',
      readCount: 2,
      writeCount: 1,
      uniqueWritePathCount: 1,
      sameActionBlockCount: 0,
      ...overrides,
    };
  }

  it('accepts well-formed facts', () => {
    expect(validateRuleBehaviorFacts(makeFacts()).valid).toBe(true);
  });

  it('accepts null counts (unavailable posture)', () => {
    expect(
      validateRuleBehaviorFacts({
        priorReadOfTarget: 'unknown',
        readCount: null,
        writeCount: null,
        uniqueWritePathCount: null,
        sameActionBlockCount: null,
      }).valid,
    ).toBe(true);
  });

  it('rejects invalid priorReadOfTarget enum', () => {
    expect(
      validateRuleBehaviorFacts(makeFacts({ priorReadOfTarget: 'maybe' as unknown as EvidenceState })).valid,
    ).toBe(false);
  });

  it('rejects non-number non-null readCount', () => {
    expect(
      validateRuleBehaviorFacts(makeFacts({ readCount: '2' as unknown as number })).valid,
    ).toBe(false);
  });

  it('rejects NaN readCount', () => {
    expect(validateRuleBehaviorFacts(makeFacts({ readCount: NaN })).valid).toBe(false);
  });

  it('rejects negative writeCount', () => {
    expect(validateRuleBehaviorFacts(makeFacts({ writeCount: -1 })).valid).toBe(false);
  });
});

// ── F. validateRuleContextV2 + unavailable invariant (acceptance C) ───────

describe('PRI-480 validateRuleContextV2 — unavailable invariant (acceptance C)', () => {
  function buildContext(overrides: Partial<RuleContextV2> = {}): RuleContextV2 {
    return {
      version: 2,
      history: {
        status: 'available',
        truncated: false,
        calls: [],
      },
      facts: {
        priorReadOfTarget: 'no',
        readCount: 0,
        writeCount: 0,
        uniqueWritePathCount: 0,
        sameActionBlockCount: 0,
      },
      ...overrides,
    };
  }

  it('accepts a well-formed available context', () => {
    expect(validateRuleContextV2(buildContext()).valid).toBe(true);
  });

  it('accepts the canonical unavailable posture (all counts null, priorRead=unknown)', () => {
    expect(validateRuleContextV2(UNAVAILABLE_RULE_CONTEXT).valid).toBe(true);
  });

  it('requires version === 2', () => {
    expect(
      validateRuleContextV2(buildContext({ version: 1 as unknown as 2 })).valid,
    ).toBe(false);
  });

  it('rejects when history.status=unavailable but priorReadOfTarget !== "unknown"', () => {
    const ctx = buildContext({
      history: { status: 'unavailable', truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'no',
        readCount: null,
        writeCount: null,
        uniqueWritePathCount: null,
        sameActionBlockCount: null,
      },
    });
    expect(validateRuleContextV2(ctx).valid).toBe(false);
  });

  it('rejects when history.status=unavailable but readCount is non-null', () => {
    const ctx = buildContext({
      history: { status: 'unavailable', truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'unknown',
        readCount: 3,
        writeCount: null,
        uniqueWritePathCount: null,
        sameActionBlockCount: null,
      },
    });
    expect(validateRuleContextV2(ctx).valid).toBe(false);
  });

  it('rejects when history.status=unavailable but writeCount is non-null', () => {
    const ctx = buildContext({
      history: { status: 'unavailable', truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'unknown',
        readCount: null,
        writeCount: 0,
        uniqueWritePathCount: null,
        sameActionBlockCount: null,
      },
    });
    expect(validateRuleContextV2(ctx).valid).toBe(false);
  });

  it('rejects when history.status=unavailable but sameActionBlockCount is non-null', () => {
    const ctx = buildContext({
      history: { status: 'unavailable', truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'unknown',
        readCount: null,
        writeCount: null,
        uniqueWritePathCount: null,
        sameActionBlockCount: 0,
      },
    });
    expect(validateRuleContextV2(ctx).valid).toBe(false);
  });

  it('rejects when sub-validators fail (invalid history.status)', () => {
    const ctx = buildContext({
      history: { status: 'broken', truncated: false, calls: [] } as unknown as RuleHistoryWindow,
    });
    expect(validateRuleContextV2(ctx).valid).toBe(false);
  });
});

// ── G. computeBehaviorFacts — exact-match prior read + counting ──────────

describe('PRI-480 computeBehaviorFacts — acceptance D', () => {
  it('returns priorReadOfTarget="yes" when a prior read hit the exact target path', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('yes');
  });

  it('returns priorReadOfTarget="no" when target was never read', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: 'src/other.ts', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('no');
  });

  it('DOES NOT substring-match: src/a.ts.bak must NOT count as a read of src/a.ts', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts.bak', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('no');
  });

  it('DOES NOT substring-match in the other direction either (target is the longer path)', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts.bak', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('no');
  });

  it('does NOT count a write hit on the target path as a prior read', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/a.ts', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('no');
  });

  it('counts search canonicalKind as a prior read of the target path', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'search', normalizedPath: 'src/a.ts', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('yes');
  });

  it('does NOT count execute/agent/other canonicalKind as a prior read', () => {
    for (const kind of ['execute', 'agent', 'other'] as readonly CanonicalKind[]) {
      const window = makeAvailableWindow([
        makeCall({ canonicalKind: kind, normalizedPath: 'src/a.ts', sequenceId: 1 }),
      ]);
      const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
      expect(facts.priorReadOfTarget).toBe('no');
    }
  });

  it('returns priorReadOfTarget="unknown" when targetPath is null', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: null, evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('unknown');
  });

  it('counts readCount = number of read/search canonicalKind calls', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', sequenceId: 1 }),
      makeCall({ canonicalKind: 'search', sequenceId: 2 }),
      makeCall({ canonicalKind: 'write', sequenceId: 3 }),
      makeCall({ canonicalKind: 'execute', sequenceId: 4 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.readCount).toBe(2);
  });

  it('counts writeCount = number of write canonicalKind calls', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'write', sequenceId: 1 }),
      makeCall({ canonicalKind: 'write', sequenceId: 2 }),
      makeCall({ canonicalKind: 'read', sequenceId: 3 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: null, evidence: 'structured_path' }, 0);
    expect(facts.writeCount).toBe(2);
  });

  it('dedupes uniqueWritePathCount by normalized path', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/a.ts', sequenceId: 1 }),
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/a.ts', sequenceId: 2 }),
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/b.ts', sequenceId: 3 }),
      makeCall({ canonicalKind: 'write', normalizedPath: null, targetEvidence: 'no_target', sequenceId: 4 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: null, evidence: 'structured_path' }, 0);
    expect(facts.uniqueWritePathCount).toBe(2);
  });

  it('echoes sameActionBlockCount back unchanged', () => {
    const window = makeAvailableWindow([]);
    expect(computeBehaviorFacts(window, { path: null, evidence: 'structured_path' }, 0).sameActionBlockCount).toBe(0);
    expect(computeBehaviorFacts(window, { path: null, evidence: 'structured_path' }, 3).sameActionBlockCount).toBe(3);
  });

  it('returns the all-null unavailable posture when window.status=unavailable', () => {
    const window: RuleHistoryWindow = {
      status: 'unavailable',
      unavailableReason: 'db locked',
      truncated: false,
      calls: [],
    };
    const facts = computeBehaviorFacts(window, 'src/a.ts', 2);
    expect(facts.priorReadOfTarget).toBe('unknown');
    expect(facts.readCount).toBeNull();
    expect(facts.writeCount).toBeNull();
    expect(facts.uniqueWritePathCount).toBeNull();
    expect(facts.sameActionBlockCount).toBeNull();
  });

  it('evidence-aware facts accept only structured-path equality as a positive target read', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', targetEvidence: 'structured_path', sequenceId: 1 }),
    ]);
    expect(computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0).priorReadOfTarget).toBe('yes');
    expect(computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'opaque_command' }, 0).priorReadOfTarget).toBe('unknown');
  });

  it('evidence-aware facts do not convert synthetic, opaque, heuristic or absent target evidence into a positive or negative read fact', () => {
    for (const targetEvidence of ['synthetic_tool_label', 'opaque_command', 'heuristic_path', 'unproven'] as const) {
      const window = makeAvailableWindow([
        makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', targetEvidence, sequenceId: 1 }),
      ]);
      expect(computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0).priorReadOfTarget).toBe('unknown');
    }
    const legacyCall = makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', sequenceId: 1 });
    delete legacyCall.targetEvidence;
    const legacy = makeAvailableWindow([legacyCall]);
    expect(computeBehaviorFacts(legacy, { path: 'src/a.ts', evidence: 'structured_path' }, 0).priorReadOfTarget).toBe('unknown');
    expect(computeBehaviorFacts(legacy, 'src/a.ts', 0).priorReadOfTarget).toBe('unknown');
  });

  it('evidence-aware uniqueWritePathCount counts only structured paths and becomes null when write target provenance is non-comparable', () => {
    const structured = makeAvailableWindow([
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/a.ts', targetEvidence: 'structured_path', sequenceId: 1 }),
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/a.ts', targetEvidence: 'structured_path', sequenceId: 2 }),
      makeCall({ canonicalKind: 'write', normalizedPath: 'src/b.ts', targetEvidence: 'structured_path', sequenceId: 3 }),
      makeCall({ canonicalKind: 'write', normalizedPath: null, targetEvidence: 'no_target', sequenceId: 4 }),
    ]);
    expect(computeBehaviorFacts(structured, { path: null, evidence: 'structured_path' }, 0).uniqueWritePathCount).toBe(2);

    for (const targetEvidence of ['synthetic_tool_label', 'opaque_command', 'heuristic_path', 'unproven'] as const) {
      const window = makeAvailableWindow([
        makeCall({ canonicalKind: 'write', normalizedPath: '<tool:apply_patch>', targetEvidence, sequenceId: 1 }),
      ]);
      expect(computeBehaviorFacts(window, { path: null, evidence: 'structured_path' }, 0).uniqueWritePathCount).toBeNull();
    }

    const legacyWrite = makeCall({ canonicalKind: 'write', normalizedPath: '<tool:apply_patch>', sequenceId: 1 });
    delete legacyWrite.targetEvidence;
    const legacy = makeAvailableWindow([legacyWrite]);
    expect(computeBehaviorFacts(legacy, null, 0).uniqueWritePathCount).toBeNull();
    expect(computeBehaviorFacts(legacy, { path: null, evidence: 'structured_path' }, 0).uniqueWritePathCount).toBeNull();
  });

  it('computeConservativeBehaviorFacts degrades exact facts when execute/other rows or truncation make history incomplete', () => {
    const read = makeCall({ canonicalKind: 'read', normalizedPath: 'src/a.ts', sequenceId: 1 });
    const write = makeCall({ canonicalKind: 'write', normalizedPath: 'src/a.ts', sequenceId: 2 });
    const complete = makeAvailableWindow([read, write]);
    expect(computeConservativeBehaviorFacts(complete, { path: 'src/a.ts', evidence: 'structured_path' }, 1)).toMatchObject({
      priorReadOfTarget: 'yes',
      readCount: 1,
      writeCount: 1,
      uniqueWritePathCount: 1,
      sameActionBlockCount: 1,
    });

    for (const history of [
      makeAvailableWindow([read, write, makeCall({ canonicalKind: 'execute', sequenceId: 3 })]),
      makeAvailableWindow([read, write, makeCall({ canonicalKind: 'other', sequenceId: 3 })]),
      { ...makeAvailableWindow([read, write]), truncated: true },
    ]) {
      expect(computeConservativeBehaviorFacts(history, { path: 'src/a.ts', evidence: 'structured_path' }, 1)).toEqual({
        priorReadOfTarget: 'unknown',
        readCount: null,
        writeCount: null,
        uniqueWritePathCount: null,
        sameActionBlockCount: null,
      });
    }
  });
});

// ── H. computeBehaviorFacts ignores calls with null paths for prior-read ─

describe('PRI-480 computeBehaviorFacts — null-path calls', () => {
  it('does not crash and reports "no" when all reads have null paths', () => {
    const window = makeAvailableWindow([
      makeCall({ canonicalKind: 'read', normalizedPath: null, sequenceId: 1 }),
    ]);
    const facts = computeBehaviorFacts(window, { path: 'src/a.ts', evidence: 'structured_path' }, 0);
    expect(facts.priorReadOfTarget).toBe('no');
  });
});

// ── Requirement 16.2 — outcome "unknown" never changes behavior facts ──────
// computeBehaviorFacts counts rows by canonicalKind/targetEvidence only and
// takes sameActionBlockCount from the caller; no count reads `outcome`.
// These tests lock that: facts must be identical whatever a row's outcome is.
describe('Requirement 16.2 — outcome is not an input to behavior facts', () => {
  const fixtureCalls = (): RuleToolCallRecord[] => [
    makeCall({ sequenceId: 1, toolName: 'read', canonicalKind: 'read', normalizedPath: 'src/a.ts' }),
    makeCall({ sequenceId: 2, toolName: 'grep', canonicalKind: 'search', normalizedPath: null, targetEvidence: 'no_target' }),
    makeCall({ sequenceId: 3, toolName: 'write', canonicalKind: 'write', normalizedPath: 'src/a.ts' }),
    makeCall({ sequenceId: 4, toolName: 'write', canonicalKind: 'write', normalizedPath: 'src/b.ts' }),
  ];
  const target = { path: 'src/a.ts', evidence: 'structured_path' } as const;
  const outcomes = ['success', 'failure', 'blocked', 'unknown'] as const;

  for (const sameActionBlockCount of [null, 0, 3]) {
    for (const outcome of outcomes) {
      it(`every row outcome="${outcome}" yields the same facts as success rows (sameActionBlockCount=${String(sameActionBlockCount)})`, () => {
        const baseline = makeAvailableWindow(fixtureCalls());
        const variant = makeAvailableWindow(fixtureCalls().map((call) => ({ ...call, outcome })));
        expect(computeBehaviorFacts(variant, target, sameActionBlockCount))
          .toEqual(computeBehaviorFacts(baseline, target, sameActionBlockCount));
        expect(computeConservativeBehaviorFacts(variant, target, sameActionBlockCount))
          .toEqual(computeConservativeBehaviorFacts(baseline, target, sameActionBlockCount));
      });
    }
  }

  it('inserting an outcome="unknown" row of a non-counting kind leaves computeBehaviorFacts unchanged', () => {
    const baseline = makeAvailableWindow(fixtureCalls());
    const withUnknown = makeAvailableWindow([
      ...fixtureCalls(),
      makeCall({ sequenceId: 5, toolName: 'bash', canonicalKind: 'other', normalizedPath: null, targetEvidence: 'no_target', outcome: 'unknown' }),
    ]);
    expect(computeBehaviorFacts(withUnknown, target, null)).toEqual(computeBehaviorFacts(baseline, target, null));
  });

  it('sameActionBlockCount is passed through verbatim and never derived from rows', () => {
    const window = makeAvailableWindow(fixtureCalls().map((call) => ({ ...call, outcome: 'blocked' as const })));
    expect(computeBehaviorFacts(window, target, null).sameActionBlockCount).toBeNull();
    expect(computeBehaviorFacts(window, target, 2).sameActionBlockCount).toBe(2);
  });
});

describe('Requirement 1.7 sessionWriteTargets in facts validation', () => {
  function ctx(history: 'available' | 'unavailable', facts: Record<string, unknown>): unknown {
    return {
      version: 2,
      history: history === 'available'
        ? { status: 'available', truncated: false, calls: [] }
        : { status: 'unavailable', unavailableReason: 'x', truncated: false, calls: [] },
      facts,
    };
  }
  const availableFacts = { priorReadOfTarget: 'no', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: 0 };
  const unavailableFacts = { priorReadOfTarget: 'unknown', readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null };
  const okTargets = { status: 'available', lowerBound: 5, includesCurrent: true };

  it('accepts a context without sessionWriteTargets (host did not provide it)', () => {
    expect(validateRuleContextV2(ctx('available', availableFacts)).valid).toBe(true);
    expect(validateRuleContextV2(UNAVAILABLE_RULE_CONTEXT).valid).toBe(true);
    expect(Object.hasOwn(UNAVAILABLE_RULE_CONTEXT.facts, 'sessionWriteTargets')).toBe(false);
  });

  it('accepts available and unavailable sessionWriteTargets', () => {
    expect(validateRuleContextV2(ctx('available', { ...availableFacts, sessionWriteTargets: okTargets })).valid).toBe(true);
    expect(validateRuleContextV2(ctx('available', { ...availableFacts, sessionWriteTargets: { status: 'unavailable', reason: 'db error' } })).valid).toBe(true);
    expect(validateRuleContextV2(ctx('available', { ...availableFacts, sessionWriteTargets: { ...okTargets, lowerBound: 0, includesCurrent: false } })).valid).toBe(true);
  });

  it('history unavailable does not constrain sessionWriteTargets (available lowerBound>0 is legal)', () => {
    const result = validateRuleContextV2(ctx('unavailable', { ...unavailableFacts, sessionWriteTargets: okTargets }));
    expect(result).toEqual({ valid: true, errors: [] });
  });

  it('history unavailable still requires counts null / priorReadOfTarget unknown', () => {
    const result = validateRuleContextV2(ctx('unavailable', { ...unavailableFacts, readCount: 3, sessionWriteTargets: okTargets }));
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('unavailable invariant: readCount must be null');
  });

  const invalidCases: readonly (readonly [string, unknown, string])[] = [
    ['non-object', 'available', 'sessionWriteTargets'],
    ['null', null, 'sessionWriteTargets'],
    ['array', [], 'sessionWriteTargets'],
    ['bad status', { status: 'maybe', lowerBound: 1, includesCurrent: true }, 'sessionWriteTargets.status'],
    ['missing status', { lowerBound: 1, includesCurrent: true }, 'sessionWriteTargets.status'],
    ['negative lowerBound', { ...okTargets, lowerBound: -1 }, 'sessionWriteTargets.lowerBound'],
    ['fractional lowerBound', { ...okTargets, lowerBound: 1.5 }, 'sessionWriteTargets.lowerBound'],
    ['NaN lowerBound', { ...okTargets, lowerBound: Number.NaN }, 'sessionWriteTargets.lowerBound'],
    ['Infinity lowerBound', { ...okTargets, lowerBound: Number.POSITIVE_INFINITY }, 'sessionWriteTargets.lowerBound'],
    ['string lowerBound', { ...okTargets, lowerBound: '5' }, 'sessionWriteTargets.lowerBound'],
    ['missing includesCurrent', { status: 'available', lowerBound: 1 }, 'sessionWriteTargets.includesCurrent'],
    ['non-boolean includesCurrent', { ...okTargets, includesCurrent: 'yes' }, 'sessionWriteTargets.includesCurrent'],
    ['unavailable missing reason', { status: 'unavailable' }, 'sessionWriteTargets.reason'],
    ['unavailable empty reason', { status: 'unavailable', reason: '' }, 'sessionWriteTargets.reason'],
    ['unavailable reason over 300', { status: 'unavailable', reason: 'r'.repeat(301) }, 'sessionWriteTargets.reason'],
    ['available with extra field', { ...okTargets, extra: 1 }, 'sessionWriteTargets.extra'],
    ['available with reason', { ...okTargets, reason: 'x' }, 'sessionWriteTargets.reason'],
    ['unavailable with lowerBound', { status: 'unavailable', reason: 'x', lowerBound: 1 }, 'sessionWriteTargets.lowerBound'],
  ];
  for (const [label, value, field] of invalidCases) {
    it(`rejects ${label} with an error naming the field`, () => {
      const result = validateRuleBehaviorFacts({ ...availableFacts, sessionWriteTargets: value });
      expect(result.valid).toBe(false);
      expect(result.errors.join(' ')).toContain(field);
    });
  }

  it('accepts a reason of exactly 300 characters', () => {
    expect(validateRuleBehaviorFacts({ ...availableFacts, sessionWriteTargets: { status: 'unavailable', reason: 'r'.repeat(300) } }).valid).toBe(true);
  });

  it('rejects a __proto__ own key inside sessionWriteTargets', () => {
    const polluted = JSON.parse('{"status":"available","lowerBound":1,"includesCurrent":true,"__proto__":{"x":1}}');
    const result = validateRuleBehaviorFacts({ ...availableFacts, sessionWriteTargets: polluted });
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('sessionWriteTargets');
  });

  it('treats an explicit undefined sessionWriteTargets as invalid (absent must be omitted, not undefined)', () => {
    const result = validateRuleBehaviorFacts({ ...availableFacts, sessionWriteTargets: undefined });
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('sessionWriteTargets');
  });
});

describe('Requirement 8.2/8.3 modeState in facts validation', () => {
  const availableFacts = { priorReadOfTarget: 'no', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: 0 };
  const unavailableFacts = { priorReadOfTarget: 'unknown', readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null };
  const T1 = '2026-12-05T10:00:00.000Z';
  const T2 = '2026-12-05T11:00:00.000Z';
  const declared = {
    version: 1,
    status: 'declared',
    acts: {
      investigate: { recordedAt: T1, revision: 1, customAnswerIds: ['q1'], crossCheck: { kind: 'reference', score: 0.5 } },
      verify: { recordedAt: T2, revision: 2, customAnswerIds: [], crossCheck: { kind: 'command', score: null } },
    },
    scopePaths: ['src/a'],
    scopeRevision: 2,
    latestSituationClass: 'substantial',
    waiversByRule: { r1: [T1, T2] },
    remindersByRule: { r1: [T1] },
    declareHint: 'pd mode declare',
    waiveHint: 'pd mode waive',
    suggestedFile: '.principles/modes/mode-abcd1234.json',
  };
  const absent = { ...declared, status: 'absent', acts: {}, scopePaths: null, scopeRevision: null, latestSituationClass: null, waiversByRule: {}, remindersByRule: {} };
  const unavailable = { ...absent, status: 'unavailable', declareHint: null, waiveHint: null, suggestedFile: null, unavailableReason: 'session_id_invalid' };
  const check = (modeState: unknown) => validateRuleBehaviorFacts({ ...availableFacts, modeState });
  const mutate = (patch: Record<string, unknown>) => ({ ...declared, ...patch });

  it('accepts declared, absent and unavailable states and an omitted modeState', () => {
    expect(check(declared).valid).toBe(true);
    expect(check(absent).valid).toBe(true);
    expect(check(unavailable).valid).toBe(true);
    expect(validateRuleBehaviorFacts(availableFacts).valid).toBe(true);
  });

  it('does not let history unavailable constrain modeState', () => {
    const ctx = { version: 2, history: { status: 'unavailable', unavailableReason: 'x', truncated: false, calls: [] }, facts: { ...unavailableFacts, modeState: declared } };
    expect(validateRuleContextV2(ctx)).toEqual({ valid: true, errors: [] });
  });

  const invalidCases: readonly (readonly [string, unknown, string])[] = [
    ['non-object', 'declared', 'modeState'],
    ['null', null, 'modeState'],
    ['array', [], 'modeState'],
    ['bad version', mutate({ version: 2 }), 'modeState.version'],
    ['bad status', mutate({ status: 'maybe' }), 'modeState.status'],
    ['unknown field', mutate({ extra: 1 }), 'modeState.extra'],
    ['unregistered act id', mutate({ acts: { dream: { recordedAt: T1, revision: 1, customAnswerIds: [] } } }), 'modeState.acts.dream'],
    ['revision 0', mutate({ acts: { verify: { recordedAt: T1, revision: 0, customAnswerIds: [] } } }), 'revision'],
    ['fractional revision', mutate({ acts: { verify: { recordedAt: T1, revision: 1.5, customAnswerIds: [] } } }), 'revision'],
    ['bad recordedAt', mutate({ acts: { verify: { recordedAt: 'yesterday', revision: 1, customAnswerIds: [] } } }), 'recordedAt'],
    ['empty custom answer id', mutate({ acts: { verify: { recordedAt: T1, revision: 1, customAnswerIds: [''] } } }), 'customAnswerIds'],
    ['crossCheck score above 1', mutate({ acts: { verify: { recordedAt: T1, revision: 1, customAnswerIds: [], crossCheck: { kind: 'command', score: 1.5 } } } }), 'crossCheck.score'],
    ['crossCheck score negative', mutate({ acts: { verify: { recordedAt: T1, revision: 1, customAnswerIds: [], crossCheck: { kind: 'command', score: -0.1 } } } }), 'crossCheck.score'],
    ['crossCheck bad kind', mutate({ acts: { verify: { recordedAt: T1, revision: 1, customAnswerIds: [], crossCheck: { kind: 'guess', score: 0 } } } }), 'crossCheck.kind'],
    ['act with extra field', mutate({ acts: { verify: { recordedAt: T1, revision: 1, customAnswerIds: [], extra: 1 } } }), 'extra'],
    ['scopePaths without revision', mutate({ scopeRevision: null }), 'scopeRevision'],
    ['revision without scopePaths', mutate({ scopePaths: null }), 'scopePaths'],
    ['empty scope path', mutate({ scopePaths: [''] }), 'scopePaths'],
    ['bad situation class', mutate({ latestSituationClass: 'chaos' }), 'latestSituationClass'],
    ['descending waivers', mutate({ waiversByRule: { r1: [T2, T1] } }), 'waiversByRule'],
    ['non-ISO reminder', mutate({ remindersByRule: { r1: ['nope'] } }), 'remindersByRule'],
    ['non-array waiver value', mutate({ waiversByRule: { r1: T1 } }), 'waiversByRule'],
    ['empty declareHint', mutate({ declareHint: '' }), 'declareHint'],
    ['overlong waiveHint', mutate({ waiveHint: 'x'.repeat(2001) }), 'waiveHint'],
    ['non-string suggestedFile', mutate({ suggestedFile: 3 }), 'suggestedFile'],
    ['unavailable without reason', { ...unavailable, unavailableReason: undefined }, 'unavailableReason'],
    ['unavailable with hint', { ...unavailable, declareHint: 'pd' }, 'declareHint'],
    ['unavailable with acts', { ...unavailable, acts: declared.acts }, 'acts'],
    ['absent with acts', { ...absent, acts: declared.acts }, 'acts'],
    ['absent with scope', { ...absent, scopePaths: ['a'], scopeRevision: 1 }, 'scopePaths'],
    ['declared with reason', mutate({ unavailableReason: 'x' }), 'unavailableReason'],
  ];
  for (const [label, value, field] of invalidCases) {
    it(`rejects ${label} with an error naming the field`, () => {
      const result = check(value);
      expect(result.valid).toBe(false);
      expect(result.errors.join(' ')).toContain(field);
    });
  }

  it('rejects __proto__ own keys at every nesting level', () => {
    const top = JSON.parse(JSON.stringify(declared).replace('{"version"', '{"__proto__":{"x":1},"version"'));
    expect(check(top).valid).toBe(false);
    const rules = JSON.parse('{"__proto__":["2026-12-05T10:00:00.000Z"]}');
    expect(check(mutate({ waiversByRule: rules })).valid).toBe(false);
    const acts = JSON.parse('{"constructor":{"recordedAt":"2026-12-05T10:00:00.000Z","revision":1,"customAnswerIds":[]}}');
    expect(check(mutate({ acts })).valid).toBe(false);
  });

  it('treats an explicit undefined modeState as invalid (absent must be omitted)', () => {
    expect(validateRuleBehaviorFacts({ ...availableFacts, modeState: undefined }).valid).toBe(false);
  });
});
