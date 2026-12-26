import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createTestStateDir, fixturePrinciple } from './fixtures/sqlite-ledger.js';
import { addPrincipleToLedger, loadLedger, readLedgerState } from '../src/principle-tree-ledger.js';

describe('ledger storage boundary', () => {
  let stateDir: string;
  beforeEach(() => { stateDir = createTestStateDir('pd-native-ledger-'); });
  afterEach(() => rmSync(dirname(stateDir), { recursive: true, force: true }));

  it('read-only discovery on a fresh workspace creates no database or legacy file', () => {
    expect(readLedgerState(stateDir).availability.status).toBe('empty');
    expect(existsSync(join(dirname(stateDir), '.pd', 'state.db'))).toBe(false);
    expect(readdirSync(stateDir)).toEqual([]);
  });
  it('persists special characters verbatim without a filesystem lock or intermediate files in the old directory', () => {
    const record = { ...fixturePrinciple('p'), text: '安全测试: "quotes", <>& and ?;', triggerPattern: '.*' };
    addPrincipleToLedger(stateDir, record);
    expect(loadLedger(stateDir).tree.principles.p).toMatchObject(record);
    expect(readdirSync(stateDir)).toEqual([]);
  });
  it('does not interpret or overwrite leftover pre-cutover data while the canonical database is missing', () => {
    const old = join(stateDir, 'principle_training_state.json');
    writeFileSync(old, 'legacy test sentinel');
    expect(readLedgerState(stateDir).availability.status).toBe('unreadable');
    expect(() => addPrincipleToLedger(stateDir, fixturePrinciple('p'))).toThrow(/cutover|migration/i);
    expect(readFileSync(old, 'utf8')).toBe('legacy test sentinel');
    expect(existsSync(join(dirname(stateDir), '.pd', 'state.db'))).toBe(false);
  });
});
