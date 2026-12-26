import { createTestStateDir } from './fixtures/sqlite-ledger.js';
/** SQLite round-trip of plugin-owned extension fields. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import {
  loadLedger,
  addPrincipleToLedger,
  updatePrinciple,
} from '../src/principle-tree-ledger.js';
import type {
  LedgerPrinciple,
} from '../src/runtime/types/ledger-store.js';

function makePrinciple(id: string): LedgerPrinciple {
  return {
    id,
    version: 1,
    text: `principle ${id}`,
    triggerPattern: 'tp',
    action: 'act',
    status: 'active',
    priority: 'P1',
    scope: 'general',
    evaluability: 'manual_only',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    derivedFromPainIds: [],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: '2026-06-24T00:00:00.000Z',
    updatedAt: '2026-06-24T00:00:00.000Z',
  };
}


describe('principle round-trip through the canonical ledger', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = createTestStateDir('pd-ledger-rt-');
  });
  afterEach(() => {
    fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
  });

  describe('extra-field preservation through save → load', () => {
    it('preserves suggestedRules and lastTriggeredAt on a principle', () => {
      // Seed the principle, THEN update with extras (updatePrinciple requires
      // the entity to already exist — fail-loud, EP-03).
      addPrincipleToLedger(stateDir, makePrinciple('p1'));

      // Attach optional/extra fields the way plugin consumers do.
      const withExtras = {
        ...makePrinciple('p1'),
        suggestedRules: ['rule-a', 'rule-b'],
        lastTriggeredAt: '2026-06-24T12:00:00.000Z',
      } as LedgerPrinciple;
      updatePrinciple(stateDir, 'p1', { ...withExtras });

      const reloaded = loadLedger(stateDir).tree.principles['p1']!;
      expect(reloaded.suggestedRules).toEqual(['rule-a', 'rule-b']);
      expect(reloaded.lastTriggeredAt).toBe('2026-06-24T12:00:00.000Z');
    });

    it('preserves an arbitrary extension field (compilationRetryCount)', () => {
      // evolution-reducer writes compilationRetryCount via updatePrinciple; it
      // is not in the Principle interface but MUST survive a round trip.
      addPrincipleToLedger(stateDir, makePrinciple('p2'));

      const withExtra = { ...makePrinciple('p2'), compilationRetryCount: 3 } as LedgerPrinciple & { compilationRetryCount: number };
      updatePrinciple(stateDir, 'p2', { ...withExtra });

      const reloaded = loadLedger(stateDir).tree.principles['p2']! as LedgerPrinciple & { compilationRetryCount?: number };
      expect(reloaded.compilationRetryCount).toBe(3);
    });

    it('preserves array fields (ruleIds / derivedFromPainIds) without duplication', () => {
      addPrincipleToLedger(stateDir, makePrinciple('p3'));

      updatePrinciple(stateDir, 'p3', {
        ruleIds: ['r1', 'r2', 'r1'],
        derivedFromPainIds: ['pain-1', 'pain-2'],
      });

      const reloaded = loadLedger(stateDir).tree.principles['p3']!;
      expect(reloaded.ruleIds).toEqual(['r1', 'r2']); // uniqueStrings applied
      expect(reloaded.derivedFromPainIds).toEqual(['pain-1', 'pain-2']);
    });
  });
});
