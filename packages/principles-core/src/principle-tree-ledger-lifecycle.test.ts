import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { mkdirSync, rmSync } from 'fs';
import type { LedgerPrinciple } from './principle-tree-ledger.js';
import {
  addPrincipleToLedger,
  updatePrinciple,
  getPrincipleSubtree,
  loadLedger,
  saveLedger,
} from './principle-tree-ledger.js';

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

function makePrinciple(overrides: Partial<LedgerPrinciple> = {}): LedgerPrinciple {
  const id = overrides.id ?? 'p-1';
  return {
    id: 'p-1',
    version: 1,
    // Phase 7.2 B1: distinct text per entry id — the exact-duplicate guard
    // would otherwise collapse same-text fixtures into one principle.
    text: `Test principle ${id}`,
    triggerPattern: 'always',
    action: 'enforce',
    status: 'active',
    priority: 'P1',
    scope: 'general',
    evaluability: 'manual_only',
    valueScore: 0.5,
    adherenceRate: 0.8,
    painPreventedCount: 0,
    derivedFromPainIds: [],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Temp directory helper
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(process.cwd(), 'tmp-test-ledger-lifecycle-' + Date.now());
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
});

// ---------------------------------------------------------------------------
// Principle CRUD & subtree queries
// ---------------------------------------------------------------------------

describe('addPrincipleToLedger', () => {
  it('adds a principle and returns it', () => {
    const p = makePrinciple();
    const result = addPrincipleToLedger(tmpDir, p);
    expect(result.id).toBe('p-1');

    const ledger = loadLedger(tmpDir);
    expect(ledger.tree.principles['p-1']).toBeDefined();
    const principle = ledger.tree.principles['p-1'];
    if (!principle) throw new Error('Expected non-null principle');
    expect(principle.id).toBe('p-1');
  });
});

describe('updatePrinciple', () => {
  it('updates fields on an existing principle', () => {
    addPrincipleToLedger(tmpDir, makePrinciple());
    const updated = updatePrinciple(tmpDir, 'p-1', { text: 'Updated text', priority: 'P0' });
    expect(updated.text).toBe('Updated text');
    expect(updated.priority).toBe('P0');
    expect(updated.id).toBe('p-1');
  });

  it('preserves fields not in updates', () => {
    addPrincipleToLedger(tmpDir, makePrinciple());
    const updated = updatePrinciple(tmpDir, 'p-1', { text: 'New text' });
    expect(updated.scope).toBe('general');
    expect(updated.ruleIds).toEqual([]);
  });

  it('deduplicates ruleIds', () => {
    addPrincipleToLedger(tmpDir, makePrinciple());
    const updated = updatePrinciple(tmpDir, 'p-1', { ruleIds: ['r-1', 'r-1', 'r-2'] });
    expect(updated.ruleIds).toEqual(['r-1', 'r-2']);
  });

  it('throws when principle does not exist', () => {
    expect(() => updatePrinciple(tmpDir, 'nonexistent', { text: 'x' })).toThrow(
      /Cannot update missing principle/,
    );
  });
});

describe('getPrincipleSubtree', () => {
  it('returns the full subtree for a principle', () => {
    const ledger = loadLedger(tmpDir);
    ledger.tree.principles['p-1'] = makePrinciple({ id: 'p-1', ruleIds: ['r-1'] });
    ledger.tree.rules['r-1'] = { id: 'r-1', principleId: 'p-1', implementationIds: ['impl-1'] };
    ledger.tree.implementations['impl-1'] = { id: 'impl-1', ruleId: 'r-1', lifecycleState: 'candidate' };
    saveLedger(tmpDir, ledger);

    const subtree = getPrincipleSubtree(tmpDir, 'p-1');
    expect(subtree).toBeDefined();
    if (!subtree) throw new Error('Expected non-null subtree');
    expect(subtree.principle.id).toBe('p-1');
    expect(subtree.rules).toHaveLength(1);
    const [ruleEntry] = subtree.rules;
    if (!ruleEntry) throw new Error('Expected non-null rule entry');
    expect(ruleEntry.rule.id).toBe('r-1');
    expect(ruleEntry.implementations).toHaveLength(1);
    const [implEntry] = ruleEntry.implementations;
    if (!implEntry) throw new Error('Expected non-null implementation entry');
    expect(implEntry.id).toBe('impl-1');
  });

  it('returns undefined for missing principle', () => {
    expect(getPrincipleSubtree(tmpDir, 'ghost')).toBeUndefined();
  });

  it('returns empty rules array for principle with no rules', () => {
    addPrincipleToLedger(tmpDir, makePrinciple({ id: 'p-1' }));
    const subtree = getPrincipleSubtree(tmpDir, 'p-1');
    expect(subtree).toBeDefined();
    if (!subtree) throw new Error('Expected non-null subtree');
    expect(subtree.rules).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// updatePrinciple — onlyFromStatus
//
// Review finding (PR #3065): a retry of an already-committed activation must
// repair a ledger still waiting for it and never override what the Owner
// decided since (an archive, a deprecation). The precondition is evaluated on
// the state read INSIDE the single-writer lock, so the caller needs no
// read-then-write of its own.
// ---------------------------------------------------------------------------

describe('updatePrinciple — onlyFromStatus precondition', () => {
  it('updates from an allowed state', () => {
    addPrincipleToLedger(tmpDir, makePrinciple({ id: 'p-guard-ok', status: 'candidate' }));

    const next = updatePrinciple(tmpDir, 'p-guard-ok', { status: 'active' }, { onlyFromStatus: ['candidate', 'probation'] });

    expect(next.status).toBe('active');
    expect(loadLedger(tmpDir).tree.principles['p-guard-ok']?.status).toBe('active');
  });

  it('refuses from any other state and leaves the principle untouched', () => {
    for (const status of ['archived', 'deprecated', 'active'] as const) {
      const id = `p-guard-${status}`;
      addPrincipleToLedger(tmpDir, makePrinciple({ id, status, updatedAt: '2026-01-01T00:00:00.000Z' }));

      expect(() => updatePrinciple(tmpDir, id, { status: 'active', updatedAt: '2026-06-01T00:00:00.000Z' }, { onlyFromStatus: ['candidate', 'probation'] }))
        .toThrow(new RegExp(`Cannot update principle "${id}" from status "${status}"`));

      const stored = loadLedger(tmpDir).tree.principles[id];
      expect(stored?.status).toBe(status);
      expect(stored?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    }
  });

  it('without the option keeps the unconditional update every existing caller relies on', () => {
    addPrincipleToLedger(tmpDir, makePrinciple({ id: 'p-guard-plain', status: 'archived' }));

    updatePrinciple(tmpDir, 'p-guard-plain', { status: 'active' });

    expect(loadLedger(tmpDir).tree.principles['p-guard-plain']?.status).toBe('active');
  });
});
