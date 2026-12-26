import { createTestStateDir } from './fixtures/sqlite-ledger.js';
/**
 * PRI-917 PR3B — appendReuseEvidence: the Ledger-layer reuse evidence writer.
 *
 * Pins the contract every later slice (decision surface, console) relies on:
 *   - append runs inside a SQLite write transaction, one entry per candidateId
 *     (idempotent replay, INV-R07);
 *   - corruption, unknown targets and malformed evidence fail without overwriting records;
 *   - append-only: existing evidence, unknown fields, and every other
 *     principle field (including updatedAt and derivedFromPainIds) are
 *     preserved untouched (INV-R05).
 *
 * Fixtures exercise a real on-disk SQLite database (EP-09 / ERR-025).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import {
  addPrincipleToLedger,
  appendReuseEvidence,
  loadLedger,
} from '../src/principle-tree-ledger.js';
import type { LedgerPrinciple } from '../src/runtime/types/ledger-store.js';
import type { ReuseEvidenceEntry } from '../src/runtime/types/principle-schema.js';

function makePrinciple(id: string): LedgerPrinciple {
  return {
    id,
    version: 1,
    text: `principle ${id}`,
    triggerPattern: 'tp',
    action: 'act',
    status: 'candidate',
    priority: 'P1',
    scope: 'general',
    evaluability: 'weak_heuristic',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    derivedFromPainIds: ['candidate-src-1'],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: '2026-06-24T00:00:00.000Z',
    updatedAt: '2026-06-24T00:00:00.000Z',
  };
}

function makeEntry(candidateId: string): ReuseEvidenceEntry {
  return {
    painId: `pain-for-${candidateId}`,
    candidateId,
    decision: 'reuse',
    actor: { kind: 'owner', id: 'owner-1' },
    reason: 'existing principle already covers this behavioral demand',
    decidedAt: '2026-09-29T00:00:00.000Z',
  };
}

describe('PRI-917 PR3B — appendReuseEvidence', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = createTestStateDir('pd-ledger-reuse-evidence-');
    addPrincipleToLedger(stateDir, makePrinciple('11111111-2222-4222-8222-222222222222'));
  });
  afterEach(() => {
    fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
  });

  function ledgerPath(): string {
    return path.join(path.dirname(stateDir), '.pd', 'state.db');
  }

  it('appends evidence and returns it with appended: true', () => {
    const entry = makeEntry('c1');
    const result = appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', entry);

    expect(result.appended).toBe(true);
    expect(result.reuseEvidence).toHaveLength(1);
    expect(result.reuseEvidence[0]).toEqual(entry);

    const stored = loadLedger(stateDir).tree.principles['11111111-2222-4222-8222-222222222222'];
    expect(stored?.reuseEvidence).toHaveLength(1);
    expect(stored?.reuseEvidence?.[0]).toEqual(entry);
  });

  it('replaying the same candidate is a no-op: no second entry, first entry kept', () => {
    const first = makeEntry('c1');
    appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', first);

    // Same candidateId, different content — the replay must NOT overwrite
    // the recorded decision with newer wording.
    const replay: ReuseEvidenceEntry = { ...first, reason: 'replayed with different wording', decidedAt: '2026-09-29T09:00:00.000Z' };
    const result = appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', replay);

    expect(result.appended).toBe(false);
    const stored = loadLedger(stateDir).tree.principles['11111111-2222-4222-8222-222222222222'];
    expect(stored?.reuseEvidence).toHaveLength(1);
    expect(stored?.reuseEvidence?.[0]).toEqual(first);
  });

  it('a different candidate appends a second entry', () => {
    appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', makeEntry('c1'));
    const result = appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', makeEntry('c2'));

    expect(result.appended).toBe(true);
    const stored = loadLedger(stateDir).tree.principles['11111111-2222-4222-8222-222222222222'];
    expect(stored?.reuseEvidence).toHaveLength(2);
    expect(stored?.reuseEvidence?.map((e) => e.candidateId)).toEqual(['c1', 'c2']);
  });

  it('refuses a non-UUID target principleId (such as legacy T-01) without mutating the ledger', () => {
    addPrincipleToLedger(stateDir, makePrinciple('T-01'));
    const before = loadLedger(stateDir);
    expect(() => appendReuseEvidence(stateDir, 'T-01', makeEntry('c-nonuuid'))).toThrow(/canonical UUID/);
    expect(loadLedger(stateDir)).toEqual(before);
  });

  it('rejects a corrupt SQLite database without replacing its bytes', () => {
    const corrupt = Buffer.from('not a SQLite database');
    fs.writeFileSync(ledgerPath(), corrupt);
    expect(() => appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', makeEntry('c1'))).toThrow();
    expect(fs.readFileSync(ledgerPath())).toEqual(corrupt);
  });

  it('refuses a missing principle without mutating the ledger', () => {
    const before = loadLedger(stateDir);
    expect(() => appendReuseEvidence(stateDir, '99999999-8888-4888-8888-888888888888', makeEntry('c1'))).toThrow(
      /missing principle "99999999-8888-4888-8888-888888888888"|principle "99999999-8888-4888-8888-888888888888" does not exist/,
    );
    expect(loadLedger(stateDir)).toEqual(before);
  });

  it('refuses a missing principle when no ledger file exists yet, without creating an empty database', () => {
    const emptyDir = createTestStateDir('pd-ledger-reuse-evidence-empty-');
    try {
      expect(() => appendReuseEvidence(emptyDir, '11111111-2222-4222-8222-222222222222', makeEntry('c1'))).toThrow(/missing principle|does not exist/);
      expect(fs.existsSync(path.join(path.dirname(emptyDir), '.pd', 'state.db'))).toBe(false);
      expect(loadLedger(emptyDir).tree.principles).toEqual({});
    } finally {
      fs.rmSync(path.dirname(emptyDir), { recursive: true, force: true });
    }
  });

  it('refuses malformed entries (fail closed, rc-3) without mutating the ledger', () => {
    const before = loadLedger(stateDir);
    const cases: Array<{ entry: unknown; detail: RegExp }> = [
      { entry: { ...makeEntry('c1'), decision: 'create' }, detail: /decision must be exactly "reuse"/ },
      { entry: { ...makeEntry('c1'), actor: { kind: 'robot', id: 'x' } }, detail: /actor\.kind must be "owner" or "ai_owner"/ },
      { entry: { ...makeEntry('c1'), actor: { kind: 'owner', id: '' } }, detail: /actor\.id must be a non-empty string/ },
      { entry: { ...makeEntry('c1'), reason: '' }, detail: /reason must be a non-empty string/ },
      { entry: { ...makeEntry('c1'), decidedAt: 'not-a-date' }, detail: /decidedAt must be a parseable date/ },
      { entry: { ...makeEntry('c1'), surprise: 1 }, detail: /unknown field "surprise"/ },
    ];
    for (const { entry, detail } of cases) {
      expect(() => appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', entry as ReuseEvidenceEntry)).toThrow(detail);
    }
    expect(loadLedger(stateDir)).toEqual(before);
  });

  it('preserves unknown fields already on the principle entry', () => {
    addPrincipleToLedger(stateDir, {
      ...makePrinciple('33333333-4444-4333-8333-444444444444'),
      zzFutureField: { note: 'unknown-to-this-schema' },
    } as LedgerPrinciple);

    appendReuseEvidence(stateDir, '33333333-4444-4333-8333-444444444444', makeEntry('c1'));

    const stored = loadLedger(stateDir).tree.principles['33333333-4444-4333-8333-444444444444'];
    expect((stored as unknown as Record<string, unknown>)['zzFutureField']).toEqual({
      note: 'unknown-to-this-schema',
    });
    expect(stored?.reuseEvidence).toHaveLength(1);
  });

  it('changes no existing principle field other than reuseEvidence (INV-R05)', () => {
    const seeded = loadLedger(stateDir).tree.principles['11111111-2222-4222-8222-222222222222'];
    expect(seeded).toBeDefined();
    const before = JSON.parse(JSON.stringify(seeded)) as LedgerPrinciple & { reuseEvidence?: ReuseEvidenceEntry[] };

    appendReuseEvidence(stateDir, '11111111-2222-4222-8222-222222222222', makeEntry('c1'));

    const after = loadLedger(stateDir).tree.principles['11111111-2222-4222-8222-222222222222'];
    expect(after).toBeDefined();
    const { reuseEvidence: beforeEvidence, ...beforeRest } = before;
    const { reuseEvidence: afterEvidence, ...afterRest } = after as LedgerPrinciple & { reuseEvidence?: ReuseEvidenceEntry[] };
    expect(beforeEvidence).toBeUndefined();
    expect(afterRest).toEqual(beforeRest);
    expect(afterEvidence).toHaveLength(1);
    // Explicitly pin the fields history has burned us on.
    expect(afterRest.derivedFromPainIds).toEqual(['candidate-src-1']);
    expect(afterRest.updatedAt).toBe('2026-06-24T00:00:00.000Z');
    expect(afterRest.status).toBe('candidate');
  });
});
