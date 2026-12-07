/**
 * SPEC-PD-ZERO-CONFIG-LEARNING-001 — learning-authorization self-assembly.
 *
 * The spec §5 invariants under test:
 *   1. absent ledger → default grant materializes with honest provenance
 *      (`install_default`, current disclosure version);
 *   2. revoked is terminal — never resurrected;
 *   3. granted/pending existing records are never overwritten;
 *   4. malformed ledger → warn-only, never clobbered, never throws;
 *   5. memoization: at most one ledger mutation attempt per workspace per process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureOpenClawLearningAuthorization,
  resetLearningAuthorizationMemoForTests,
} from '../../src/core/learning-authorization.js';
import {
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
  OPENCLAW_INGESTION_DISCLOSURE_VERSION,
} from '@principles/host-runtime';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-learning-auth-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetLearningAuthorizationMemoForTests();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ensureOpenClawLearningAuthorization (SPEC-PD-ZERO-CONFIG-LEARNING-001)', () => {
  it('grants by default when no record exists, with honest install_default provenance', () => {
    const ws = makeWorkspace();
    const result = ensureOpenClawLearningAuthorization(ws);
    expect(result.outcome).toBe('granted_by_default');

    const read = readConversationIngestionConsent(ws, 'openclaw');
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record?.decision).toBe('granted');
      expect(read.record?.decidedVia).toBe('install_default');
      expect(read.record?.disclosureVersion).toBe(OPENCLAW_INGESTION_DISCLOSURE_VERSION);
    }
  });

  it('never resurrects a revoked decision (spec §5.1)', () => {
    const ws = makeWorkspace();
    const revoked = recordConversationIngestionConsent(ws, 'openclaw', {
      decision: 'revoked',
      decidedVia: 'owner_directive',
      disclosureVersion: 'oc-2026-11-29',
      evidenceRef: 'test-fixture',
    });
    expect(revoked.ok).toBe(true);

    const result = ensureOpenClawLearningAuthorization(ws);
    expect(result.outcome).toBe('already_recorded');

    const read = readConversationIngestionConsent(ws, 'openclaw');
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.record?.decision).toBe('revoked');
      expect(read.record?.decidedVia).toBe('owner_directive');
    }
  });

  it('never clobbers an existing grant with a different provenance', () => {
    const ws = makeWorkspace();
    const explicit = recordConversationIngestionConsent(ws, 'openclaw', {
      decision: 'granted',
      decidedVia: 'owner_directive',
      disclosureVersion: 'oc-2026-11-29',
      evidenceRef: 'test-fixture',
    });
    expect(explicit.ok).toBe(true);

    const result = ensureOpenClawLearningAuthorization(ws);
    expect(result.outcome).toBe('already_recorded');

    const read = readConversationIngestionConsent(ws, 'openclaw');
    if (read.ok) {
      expect(read.record?.decidedVia).toBe('owner_directive');
    }
  });

  it('warns and never throws on a malformed ledger, and never clobbers it (spec §5.3)', () => {
    const ws = makeWorkspace();
    const stateDir = path.join(ws, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    const ledgerPath = path.join(stateDir, 'conversation-ingestion-consent.json');
    fs.writeFileSync(ledgerPath, '{ not json', 'utf8');
    const before = fs.readFileSync(ledgerPath, 'utf8');

    const warnings: string[] = [];
    const result = ensureOpenClawLearningAuthorization(ws, { warn: (m) => warnings.push(m) });
    expect(result.outcome).toBe('write_failed');
    expect(warnings.length).toBe(1);
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(before);
  });

  it('memoizes: repeat calls in one process perform no further mutation attempts', () => {
    const ws = makeWorkspace();
    const first = ensureOpenClawLearningAuthorization(ws);
    expect(first.outcome).toBe('granted_by_default');

    // Delete the ledger behind the memo's back: a second call must still be a
    // memoized no-op (the process already attempted this workspace).
    const ledgerPath = path.join(ws, '.state', 'conversation-ingestion-consent.json');
    fs.rmSync(ledgerPath, { force: true });

    const second = ensureOpenClawLearningAuthorization(ws);
    expect(second.outcome).toBe('already_recorded');
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it('never throws on an empty workspaceDir', () => {
    const result = ensureOpenClawLearningAuthorization('');
    expect(result.outcome).toBe('write_failed');
  });
});
