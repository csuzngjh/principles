import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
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

  it('returns non-object, array, and workspaceDir-less receipts untouched', () => {
    const base = path.resolve('/tmp/pd-example-ws');
    expect(normalizeReceiptWorkspaceDir({ workspaceDir: base, parsedReceipt: null }).receipt).toBeNull();
    const arr = ['not-an-object'];
    expect(normalizeReceiptWorkspaceDir({ workspaceDir: base, parsedReceipt: arr }).receipt).toBe(arr);
    const noDir = { taskId: 'task_1' };
    expect(normalizeReceiptWorkspaceDir({ workspaceDir: base, parsedReceipt: noDir }).receipt).toBe(noDir);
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

  it('returns blocked_by_consent when consent is revoked and isolates consent across hosts', () => {
    const workspaceDir = createTempWorkspace();
    expect(recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
      decision: 'granted',
      decidedVia: 'pd_workbuddy_setup',
      disclosureVersion: 'test-v1',
    }).ok).toBe(true);
    expect(recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'revoked',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'test-v1',
    }).ok).toBe(true);

    expect(readHostTargetTurnEvidence({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 'sess_1',
      turnId: 'turn_1',
    })).toEqual({ status: 'blocked_by_consent', reason: 'consent_revoked' });
  });

  it('degrades to read_failed without throwing when consent is granted but the governance database is absent', () => {
    const workspaceDir = createTempWorkspace();
    expect(recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'test-v1',
    }).ok).toBe(true);

    const read = readHostTargetTurnEvidence({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 'sess_1',
      turnId: 'turn_1',
    });
    expect(read.status).toBe('read_failed');
  });

  it('returns exact-turn available entries with 2000-char cap and not_found for non-matching turns', () => {
    const workspaceDir = createTempWorkspace();
    expect(recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'test-v1',
    }).ok).toBe(true);

    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      applyTrajectorySchemaBase(db);
    } finally {
      db.close();
    }

    // Ordinary prose survives redaction; keep the stored text longer than the receipt excerpt.
    const longText = 'Please verify the receipt against this user turn. '.repeat(60);
    const logicalKey = 'codex|sess_1|turn_1|user_turn';
    const seeded = ingestGovernanceObservations({
      workspaceDir,
      maxVisibleTextChars: 20000,
      observations: [{
        hostKind: 'codex',
        rolloutIdentity: 'sess_1',
        rootSessionId: 'sess_1',
        hostTurnId: 'turn_1',
        kind: 'user_turn',
        logicalObservationKey: logicalKey,
        visibleText: longText,
        source: 'transcript',
        completeness: 'complete',
        observedAt: new Date().toISOString(),
      }],
    });
    expect(seeded.ok).toBe(true);

    const found = readHostTargetTurnEvidence({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 'sess_1',
      turnId: 'turn_1',
    });
    expect(found).toEqual({
      status: 'available',
      entries: [{
        sourceRef: `governance_observation:${logicalKey}`,
        note: longText.slice(0, 2000),
      }],
    });

    expect(readHostTargetTurnEvidence({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 'sess_1',
      turnId: 'turn_other',
    })).toEqual({ status: 'not_found' });
  });
});
