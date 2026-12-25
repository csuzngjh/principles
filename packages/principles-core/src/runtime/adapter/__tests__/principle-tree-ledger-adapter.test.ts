/**
 * PrincipleTreeLedgerAdapter unit tests.
 *
 * Bug-O L3a coverage — verifies the `activatePrinciple` method that bridges
 * ApprovalsConsoleModel.approve() to the principle-tree-ledger status upgrade.
 *
 * Tested behaviors:
 *   1. `activatePrinciple` succeeds and upgrades ledger status 'candidate' -> 'active'.
 *   2. `activatePrinciple` on a missing principle returns `{ ok: false, reason }`
 *      WITHOUT throwing (rc-9-no-silent-fallback).
 *   3. `activatePrinciple` on one principle does not affect other principles' status.
 *
 * ERR entries considered:
 *   - ERR-009 / ERR-010: fail loud on missing required data — `updatePrinciple`
 *     throws when the principle id is not in the ledger. We surface that as
 *     `{ ok: false, reason }` so the caller can record a non-fatal warning
 *     instead of rolling back the already-committed activation (rc-9).
 *   - ERR-015 / ERR-018: loop-state freshness — `activatePrinciple` re-reads
 *     the ledger inside `updatePrinciple`'s mutateLedger, so it always acts
 *     on the latest committed state (no stale in-memory snapshot).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { PrincipleTreeLedgerAdapter } from '../principle-tree-ledger-adapter.js';
import { loadLedger, updatePrinciple } from '../../../principle-tree-ledger.js';
import type { LedgerPrincipleEntry } from '../../candidate-intake.js';

// ── Test Setup ─────────────────────────────────────────────────────────────

let tempDir: string;
let stateDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ledger-adapter-test-'));
  stateDir = path.join(tempDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  // On Windows, SQLite / file lock handles may not release immediately.
  // Retry the cleanup with a short delay to avoid EPERM errors.
  let attempts = 0;
  const maxAttempts = 5;
  while (attempts < maxAttempts) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      break;
    } catch (err) {
      attempts++;
      if (attempts >= maxAttempts) {
        console.warn(
          `Failed to clean up temp dir after ${maxAttempts} attempts:`,
          err instanceof Error ? err.message : String(err),
        );
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
});

// ── Helpers ────────────────────────────────────────────────────────────────

function makeProbationEntry(overrides: Partial<LedgerPrincipleEntry> = {}): LedgerPrincipleEntry {
  const id = overrides.id ?? 'a1b2c3d4-1111-4222-8333-444455556666';
  return {
    id,
    title: `Test principle ${id}`,
    // Phase 7.2 B1: distinct text per entry id — the ledger's exact-duplicate
    // guard would otherwise collapse same-text fixtures into one principle.
    text: `Avoid silent fallback — surface a reason (rc-9). [${id}]`,
    triggerPattern: 'before_tool_call',
    action: 'inject review note',
    status: 'probation',
    evaluability: 'weak_heuristic',
    sourceRef: `candidate://candidate-${id}`,
    createdAt: '2026-06-29T00:00:00.000Z',
    ...overrides,
  };
}

// ── Bug-O L3a: activatePrinciple ───────────────────────────────────────────

describe('PrincipleTreeLedgerAdapter — activatePrinciple (Bug-O L3a)', () => {
  it('upgrades a candidate principle to active and returns { ok: true }', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    const entry = makeProbationEntry({ id: 'P_activate_ok' });
    adapter.writeProbationEntry(entry);

    const result = adapter.activatePrinciple('P_activate_ok');

    expect(result.ok).toBe(true);

    // Verify ledger state — writeProbationEntry records status='candidate',
    // activatePrinciple must flip it to 'active' on disk (rc-9: no silent
    // fallback; the caller relies on the persisted state being current).
    const ledger = loadLedger(stateDir);
    const stored = ledger.tree.principles.P_activate_ok;
    expect(stored).toBeDefined();
    expect(stored?.status).toBe('active');
    // updatedAt must be refreshed by activatePrinciple so callers can observe
    // when the upgrade happened, not when the principle was first written.
    expect(stored?.updatedAt).not.toBe(entry.createdAt);
  });

  it('returns { ok: false, reason } without throwing when principle is missing', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });

    // No prior writeProbationEntry call — the ledger has no principles.
    // updatePrinciple() inside activatePrinciple throws
    //   "Cannot update missing principle \"<id>\"."
    // We must surface that as a non-fatal { ok: false, reason } instead of
    // propagating the throw (rc-9-no-silent-fallback + ERR-009/ERR-010).
    const result = adapter.activatePrinciple('P_does_not_exist');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Reason must be structured + actionable (cli-6-output-next-action).
      expect(result.reason).toContain('ledger_activate_failed');
      expect(result.reason).toContain('Cannot update missing principle');
      expect(result.reason).toContain('P_does_not_exist');
    }

    // Ledger on disk must remain empty — no orphan rows written on failure.
    const ledger = loadLedger(stateDir);
    expect(Object.keys(ledger.tree.principles)).toHaveLength(0);
  });

  it('does not affect other principles when activating one (rc-7 loop-state freshness)', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });

    // Seed two candidate principles.
    const entryA = makeProbationEntry({ id: 'P_target' });
    const entryB = makeProbationEntry({ id: 'P_bystander' });
    adapter.writeProbationEntry(entryA);
    adapter.writeProbationEntry(entryB);

    // Sanity check: both are candidates before activation.
    const before = loadLedger(stateDir);
    expect(before.tree.principles.P_target?.status).toBe('candidate');
    expect(before.tree.principles.P_bystander?.status).toBe('candidate');

    // Activate ONLY P_target.
    const result = adapter.activatePrinciple('P_target');
    expect(result.ok).toBe(true);

    // P_target flips to active; P_bystander stays candidate. This guards
    // against accidental bulk-update / stale-snapshot regressions
    // (ERR-015 / ERR-018 stale loop state class).
    const after = loadLedger(stateDir);
    expect(after.tree.principles.P_target?.status).toBe('active');
    expect(after.tree.principles.P_bystander?.status).toBe('candidate');

    // Bystander's updatedAt must be untouched.
    expect(after.tree.principles.P_bystander?.updatedAt).toBe(entryB.createdAt);
  });
});

// ── Owner Decision Experience v1 Phase A — plural + presence lookups (§9.1) ─

describe('PrincipleTreeLedgerAdapter — listForCandidate / hasPrinciple (Phase A)', () => {
  it('listForCandidate returns every principle referencing the candidate (0, 1, and many)', () => {
    // writeProbationEntry is idempotent per candidateId per adapter instance,
    // so a genuine two-principles-one-candidate ledger needs two instances
    // (the pathological state this lookup exists to expose).
    new PrincipleTreeLedgerAdapter({ stateDir })
      .writeProbationEntry(makeProbationEntry({ id: 'P_one', sourceRef: 'candidate://candidate-c1' }));
    new PrincipleTreeLedgerAdapter({ stateDir })
      .writeProbationEntry(makeProbationEntry({ id: 'P_two', sourceRef: 'candidate://candidate-c1' }));
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry({ id: 'P_three', sourceRef: 'candidate://candidate-c2' }));

    expect(adapter.listForCandidate('candidate-c1').map((m) => m.id).sort()).toEqual(['P_one', 'P_two']);
    expect(adapter.listForCandidate('candidate-c2')).toEqual([{ id: 'P_three' }]);
    expect(adapter.listForCandidate('candidate-unknown')).toEqual([]);
  });

  it('hasPrinciple checks ledger presence by principle id (durable-binding verification)', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry({ id: 'P_present' }));

    expect(adapter.hasPrinciple('P_present')).toBe(true);
    expect(adapter.hasPrinciple('P_absent')).toBe(false);
    // Empty string must not match anything (rc-3 fail-loud adjacent).
    expect(adapter.hasPrinciple('')).toBe(false);
  });
});

// ── PRI-917 PR3B Phase 2: reuse resolution lookup + evidence append ────────

describe('PrincipleTreeLedgerAdapter — findReuseResolutionForCandidate / appendReuseEvidence', () => {
  it('returns null for a candidate with no recorded reuse resolution', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry());
    expect(adapter.findReuseResolutionForCandidate('candidate-P_test_001')).toBeNull();
    expect(adapter.findReuseResolutionForCandidate('never-seen-candidate')).toBeNull();
  });

  it('appends evidence and resolves it by candidateId, round-trip through the ledger file', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry());
    const principleId = 'a1b2c3d4-1111-4222-8333-444455556666';
    const entry = {
      painId: 'pain-1',
      candidateId: 'candidate-P_test_001',
      decision: 'reuse' as const,
      actor: { kind: 'owner' as const, id: 'owner-1' },
      reason: 'covers the same demand',
      decidedAt: '2026-09-29T00:00:00.000Z',
    };

    const appended = adapter.appendReuseEvidence(principleId, entry);
    expect(appended.appended).toBe(true);
    expect(appended.reuseEvidence).toHaveLength(1);

    const resolved = adapter.findReuseResolutionForCandidate('candidate-P_test_001');
    expect(resolved).toEqual({ principleId, evidence: entry });
    // Persisted through the real file, not just in memory.
    const stored = loadLedger(stateDir).tree.principles[principleId];
    expect(stored?.reuseEvidence).toHaveLength(1);
  });

  it('append is idempotent per candidateId and the lookup returns the original entry', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry());
    const principleId = 'a1b2c3d4-1111-4222-8333-444455556666';
    const entry = {
      painId: 'pain-1',
      candidateId: 'candidate-P_test_001',
      decision: 'reuse' as const,
      actor: { kind: 'ai_owner' as const, id: 'ai-1' },
      reason: 'first verdict',
      decidedAt: '2026-09-29T00:00:00.000Z',
    };
    adapter.appendReuseEvidence(principleId, entry);
    const replay = adapter.appendReuseEvidence(principleId, { ...entry, reason: 'replayed wording' });

    expect(replay.appended).toBe(false);
    expect(adapter.findReuseResolutionForCandidate('candidate-P_test_001')?.evidence.reason).toBe('first verdict');
  });
});

// ── PRI-915: ledger availability ───────────────────────────────────────────

describe('PrincipleTreeLedgerAdapter.isAvailable (PRI-915)', () => {
  it('is true on a fresh workspace with no ledger file (a true empty ledger)', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    expect(adapter.isAvailable()).toBe(true);
    expect(adapter.hasPrinciple('a1b2c3d4-1111-4222-8333-444455556666')).toBe(false);
  });

  it('is true when the ledger reads back, false when the file is corrupt', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry());
    expect(adapter.isAvailable()).toBe(true);

    // Simulate a truncated/corrupted ledger file (e.g. mid-write disk failure).
    const ledgerPath = path.join(stateDir, 'principle_training_state.json');
    fs.writeFileSync(ledgerPath, '{ truncated', 'utf-8');

    expect(adapter.isAvailable()).toBe(false);
    // Documented collapse (PRI-915): membership answers are meaningless while
    // unavailable — callers MUST consult isAvailable first.
    expect(adapter.hasPrinciple('a1b2c3d4-1111-4222-8333-444455556666')).toBe(false);
  });
});

// Review finding (PR #3065): `--retry-activation` re-runs the ledger upgrade
// for an activation that was committed EARLIER. It may repair a ledger still
// waiting for that activation; it must never overwrite a lifecycle decision
// the Owner made since.
describe('PrincipleTreeLedgerAdapter — completeActivation', () => {
  const ledgerFile = (): string => path.join(stateDir, 'principle_training_state.json');

  it('repairs a ledger a committed activation left at candidate or probation', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry({ id: 'P_complete_candidate' }));
    adapter.writeProbationEntry(makeProbationEntry({ id: 'P_complete_probation' }));
    updatePrinciple(stateDir, 'P_complete_probation', { status: 'probation' });

    expect(adapter.completeActivation('P_complete_candidate')).toEqual({ ok: true, outcome: 'activated' });
    expect(adapter.completeActivation('P_complete_probation')).toEqual({ ok: true, outcome: 'activated' });
    expect(loadLedger(stateDir).tree.principles.P_complete_candidate?.status).toBe('active');
    expect(loadLedger(stateDir).tree.principles.P_complete_probation?.status).toBe('active');
  });

  it('is an idempotent no-op for a principle that is already active — the file is not even rewritten', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    adapter.writeProbationEntry(makeProbationEntry({ id: 'P_complete_active' }));
    adapter.activatePrinciple('P_complete_active');
    const before = fs.readFileSync(ledgerFile(), 'utf-8');

    expect(adapter.completeActivation('P_complete_active')).toEqual({ ok: true, outcome: 'already_active' });
    expect(fs.readFileSync(ledgerFile(), 'utf-8')).toBe(before);
  });

  it('keeps a later Owner decision — archived and deprecated stay as they are and are reported', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    for (const status of ['archived', 'deprecated'] as const) {
      const id = `P_complete_${status}`;
      adapter.writeProbationEntry(makeProbationEntry({ id }));
      updatePrinciple(stateDir, id, { status });

      expect(adapter.completeActivation(id)).toEqual({
        ok: false,
        reason: expect.stringContaining(`ledger_activate_skipped: principle ${id} is ${status}`),
      });
      expect(loadLedger(stateDir).tree.principles[id]?.status).toBe(status);
    }
  });

  it('reports a missing principle and a corrupt ledger as failures instead of throwing', () => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir });
    const missing = adapter.completeActivation('P_does_not_exist');
    expect(missing).toEqual({ ok: false, reason: expect.stringContaining('Cannot update missing principle') });

    adapter.writeProbationEntry(makeProbationEntry({ id: 'P_complete_corrupt' }));
    fs.writeFileSync(ledgerFile(), '{ truncated', 'utf-8');
    const corrupt = adapter.completeActivation('P_complete_corrupt');
    expect(corrupt).toEqual({ ok: false, reason: expect.stringContaining('ledger_activate_failed: ledger_') });
  });
});
