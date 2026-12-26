import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirname } from 'node:path';
import { rmSync } from 'node:fs';
import { createTestStateDir, fixturePrinciple, withTestLedgerDb } from './fixtures/sqlite-ledger.js';
import { addPrincipleToLedger, loadLedger, updatePrinciple } from '../src/principle-tree-ledger.js';

describe('SQLite writer arbitration', () => {
  let stateDir: string;
  beforeEach(() => { stateDir = createTestStateDir('pd-native-ledger-'); });
  afterEach(() => rmSync(dirname(stateDir), { recursive: true, force: true }));

  it('a second connection cannot acquire a write transaction until the active writer releases it', () => {
    addPrincipleToLedger(stateDir, fixturePrinciple('seed'));
    withTestLedgerDb(stateDir, first => withTestLedgerDb(stateDir, second => {
      const a = first.getDb(), b = second.getDb();
      b.pragma('busy_timeout=0');
      a.exec('BEGIN IMMEDIATE');
      try {
        a.prepare('UPDATE principles SET text=? WHERE id=?').run('uncommitted', 'seed');
        expect(b.prepare('SELECT text FROM principles WHERE id=?').pluck().get('seed')).toBe('Principle seed');
        expect(() => b.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
      } finally { a.exec('ROLLBACK'); }
      b.exec('BEGIN IMMEDIATE');
      try { b.prepare('UPDATE principles SET text=? WHERE id=?').run('committed', 'seed'); b.exec('COMMIT'); }
      catch (err) { if (b.inTransaction) b.exec('ROLLBACK'); throw err; }
    }));
    expect(loadLedger(stateDir).tree.principles.seed?.text).toBe('committed');
  });

  it('closing an interrupted writer discards uncommitted changes and does not strand a lock', () => {
    addPrincipleToLedger(stateDir, fixturePrinciple('seed'));
    withTestLedgerDb(stateDir, c => {
      c.getDb().exec('BEGIN IMMEDIATE');
      c.getDb().prepare('UPDATE principles SET text=? WHERE id=?').run('incomplete', 'seed');
    });
    expect(loadLedger(stateDir).tree.principles.seed?.text).toBe('Principle seed');
    updatePrinciple(stateDir, 'seed', { text: 'next writer' });
    expect(loadLedger(stateDir).tree.principles.seed?.text).toBe('next writer');
  });
});
