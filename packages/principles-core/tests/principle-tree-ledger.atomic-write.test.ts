import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirname } from 'node:path';
import { readdirSync, rmSync } from 'node:fs';
import { createTestStateDir, fixturePrinciple, withTestLedgerDb } from './fixtures/sqlite-ledger.js';
import { addPrincipleToLedger, loadLedger, updatePrinciple } from '../src/principle-tree-ledger.js';

describe('ledger SQLite atomicity', () => {
  let stateDir: string;
  beforeEach(() => { stateDir = createTestStateDir('pd-native-ledger-'); });
  afterEach(() => rmSync(dirname(stateDir), { recursive: true, force: true }));

  it('rolls back the principle row if metadata persistence fails and allows a normal retry', () => {
    addPrincipleToLedger(stateDir, fixturePrinciple('p1'));
    const before = loadLedger(stateDir);
    withTestLedgerDb(stateDir, c => c.getDb().exec(`
      CREATE TRIGGER reject_meta BEFORE INSERT ON principle_ledger_meta
      WHEN NEW.key = 'last_updated' BEGIN SELECT RAISE(ABORT, 'synthetic ledger metadata failure'); END
    `));
    expect(() => addPrincipleToLedger(stateDir, fixturePrinciple('p2'))).toThrow(/synthetic ledger metadata failure/);
    expect(() => updatePrinciple(stateDir, 'p1', { text: 'should not commit' })).toThrow(/synthetic ledger metadata failure/);
    expect(loadLedger(stateDir)).toEqual(before);
    withTestLedgerDb(stateDir, c => c.getDb().exec('DROP TRIGGER reject_meta'));
    addPrincipleToLedger(stateDir, fixturePrinciple('p2'));
    expect(Object.keys(loadLedger(stateDir).tree.principles)).toEqual(['p1', 'p2']);
  });

  it('persists successive rows, without JSON snapshots, unpredictable temp directories, or lock sidecars', () => {
    for (let n = 0; n < 10; n++) addPrincipleToLedger(stateDir, fixturePrinciple('p' + n));
    const reopened = loadLedger(stateDir).tree.principles;
    for (let n = 0; n < 10; n++) expect(reopened['p' + n]).toMatchObject(fixturePrinciple('p' + n));
    expect(readdirSync(stateDir)).toEqual([]);
    expect(withTestLedgerDb(stateDir, c => c.getDb().pragma('integrity_check', { simple: true }))).toBe('ok');
  });
});
