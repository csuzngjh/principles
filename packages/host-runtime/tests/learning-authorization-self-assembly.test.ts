/**
 * ensureLearningAuthorizationSelfAssembled — SPEC-PD-ZERO-CONFIG-LEARNING-001.
 * The host-neutral primitive behind every capture host's zero-config
 * self-assembly. The invariant set is the safety contract:
 * never-present → granted once; ANY existing decision terminal; malformed
 * ledger never clobbered; never throws.
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureLearningAuthorizationSelfAssembled,
  recordConversationIngestionConsent,
  readConversationIngestionConsent,
  getConversationIngestionConsentPath,
} from '../src/conversation-ingestion/consent.js';

const dirs: string[] = [];
function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pd-la-selfasm-'));
  dirs.push(root);
  mkdirSync(path.join(root, '.state'), { recursive: true });
  return root;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ensureLearningAuthorizationSelfAssembled', () => {
  it('grants by default when no record exists (absent = never asked)', () => {
    const ws = workspace();
    const result = ensureLearningAuthorizationSelfAssembled(ws, 'codex');
    expect(result.outcome).toBe('granted_by_default');
    const read = readConversationIngestionConsent(ws, 'codex');
    expect(read.ok && read.record?.decision).toBe('granted');
    expect(read.ok && read.record?.decidedVia).toBe('install_default');
  });

  it('never overwrites a revoked record — revocation is terminal', () => {
    const ws = workspace();
    recordConversationIngestionConsent(ws, 'codex', {
      decision: 'revoked',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'cx-test',
    });
    const result = ensureLearningAuthorizationSelfAssembled(ws, 'codex');
    expect(result.outcome).toBe('already_recorded');
    const read = readConversationIngestionConsent(ws, 'codex');
    expect(read.ok && read.record?.decision).toBe('revoked');
  });

  it('preserves an existing granted record without rewriting it', () => {
    const ws = workspace();
    recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'wb-test',
    });
    const result = ensureLearningAuthorizationSelfAssembled(ws, 'workbuddy');
    expect(result.outcome).toBe('already_recorded');
    const read = readConversationIngestionConsent(ws, 'workbuddy');
    expect(read.ok && read.record?.decidedVia).toBe('pd_codex_setup');
  });

  it('never clobbers a malformed ledger and reports write_failed without throwing', () => {
    const ws = workspace();
    writeFileSync(getConversationIngestionConsentPath(ws), '{"hosts":{"codex":garbage');
    const result = ensureLearningAuthorizationSelfAssembled(ws, 'codex');
    expect(result.outcome).toBe('write_failed');
    // The malformed bytes are still there — the read path keeps failing loud.
    const read = readConversationIngestionConsent(ws, 'codex');
    expect(read.ok).toBe(false);
  });

  it('is host-neutral: each host kind materializes its own record independently', () => {
    const ws = workspace();
    ensureLearningAuthorizationSelfAssembled(ws, 'codex');
    const wb = ensureLearningAuthorizationSelfAssembled(ws, 'workbuddy');
    expect(wb.outcome).toBe('granted_by_default');
    const readWb = readConversationIngestionConsent(ws, 'workbuddy');
    const readCx = readConversationIngestionConsent(ws, 'codex');
    expect(readWb.ok && readWb.record?.decision).toBe('granted');
    expect(readCx.ok && readCx.record?.decision).toBe('granted');
  });

  it('never throws on invalid input', () => {
    expect(ensureLearningAuthorizationSelfAssembled('', 'codex').outcome).toBe('write_failed');
    expect(ensureLearningAuthorizationSelfAssembled('/nonexistent', 'nope' as never).outcome).toBe('write_failed');
  });
});
