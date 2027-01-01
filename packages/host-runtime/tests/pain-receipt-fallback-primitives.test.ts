import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  normalizeHostEventId,
  normalizeReceiptWorkspaceDir,
  readHostTargetTurnEvidence,
} from '../src/pain-receipt-fallback-primitives.js';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-primitives-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('normalizeHostEventId', () => {
  it('returns undefined when absent and trims valid ids', () => {
    expect(normalizeHostEventId({ value: undefined, allowEmpty: false })).toBeUndefined();
    expect(normalizeHostEventId({ value: '  sess_123  ', allowEmpty: false })).toBe('sess_123');
  });

  it('respects allowEmpty for empty or whitespace strings', () => {
    expect(normalizeHostEventId({ value: '   ', allowEmpty: true })).toBeUndefined();
    expect(normalizeHostEventId({ value: '   ', allowEmpty: false })).toBeNull();
    expect(normalizeHostEventId({ value: '', allowEmpty: false })).toBeNull();
  });

  it('rejects non-strings, oversized ids, and sentinel session ids', () => {
    expect(normalizeHostEventId({ value: 42, allowEmpty: false })).toBeNull();
    expect(normalizeHostEventId({ value: 'x'.repeat(201), allowEmpty: false })).toBeNull();
    expect(normalizeHostEventId({ value: 'x'.repeat(200), allowEmpty: false })).toBe('x'.repeat(200));
    expect(normalizeHostEventId({ value: 'unknown', allowEmpty: false })).toBeNull();
  });
});

describe('normalizeReceiptWorkspaceDir', () => {
  it('resolves both host workspaceDir and non-empty receipt workspaceDir', () => {
    const base = path.resolve('/tmp/pd-example-ws');
    const result = normalizeReceiptWorkspaceDir({
      workspaceDir: path.join(base, '.'),
      parsedReceipt: { workspaceDir: path.join(base, 'sub', '..'), taskId: 'task_1' },
    });
    expect(result.workspaceDir).toBe(base);
    expect(result.receipt).toEqual({ workspaceDir: base, taskId: 'task_1' });
  });

  it('does not turn an empty receipt workspaceDir into process.cwd()', () => {
    const base = path.resolve('/tmp/pd-example-ws');
    const original = { workspaceDir: '', taskId: 'task_1' };
    const result = normalizeReceiptWorkspaceDir({
      workspaceDir: base,
      parsedReceipt: original,
    });
    expect(result.workspaceDir).toBe(base);
    expect(result.receipt).toBe(original);
  });

  it('returns non-object and array receipts untouched', () => {
    const base = path.resolve('/tmp/pd-example-ws');
    expect(normalizeReceiptWorkspaceDir({ workspaceDir: base, parsedReceipt: null }).receipt).toBeNull();
    const arr = ['not-an-object'];
    expect(normalizeReceiptWorkspaceDir({ workspaceDir: base, parsedReceipt: arr }).receipt).toBe(arr);
  });
});

describe('readHostTargetTurnEvidence', () => {
  it('returns blocked_by_consent before querying governance store when consent is missing', () => {
    const workspaceDir = createTempWorkspace();
    const read = readHostTargetTurnEvidence({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 'sess_1',
      turnId: 'turn_1',
    });
    expect(read).toEqual({ status: 'blocked_by_consent', reason: 'consent_missing' });
  });
});
