import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('PRI-443 Phase 4: principle-tree-ledger atomic roundtrip', () => {
  it('saveLedger → loadLedger roundtrip preserves data atomically', async () => {
    const { loadLedger, addPrincipleToLedger } = await import('../../principle-tree-ledger.js');

    const tmpDir = mkdtempSync(join(tmpdir(), 'pri443-phase4-'));
    try {
      const principle = {
        id: 'pri-test-001',
        version: 1,
        text: 'Always validate user input before processing',
        triggerPattern: 'user_input_received',
        action: 'validate_input',
        status: 'active' as const,
        priority: 'P1' as const,
        scope: 'domain' as const,
        evaluability: 'deterministic' as const,
        valueScore: 0.8,
        adherenceRate: 0.95,
        painPreventedCount: 3,
        derivedFromPainIds: ['pain-1'],
        ruleIds: ['rule-1'],
        conflictsWithPrincipleIds: [],
        createdAt: '2026-06-22T00:00:00.000Z',
        updatedAt: '2026-06-22T00:00:00.000Z',
      };

      addPrincipleToLedger(join(tmpDir, '.state'), principle);
      const loaded = loadLedger(join(tmpDir, '.state'));

      expect(loaded.tree.principles['pri-test-001']).toBeDefined();
      expect(loaded.tree.principles['pri-test-001']?.text).toBe('Always validate user input before processing');
      expect(loaded.tree.principles['pri-test-001']?.status).toBe('active');

      // Verify the .tmp file was cleaned up (atomic write completed)
      const tmpFile = join(tmpDir, 'principle_training_state.json.tmp');
      expect(existsSync(tmpFile)).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
