import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION,
  deriveConversationIngestionConsentState,
  getConversationIngestionConsentPath,
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
} from '../src/conversation-ingestion/consent.js';

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-conv-consent-'));
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('conversation-ingestion consent ledger v3 — single authority (Clean-Slate)', () => {
  it('ignores a stray legacy .pd/codex-ingestion-consent.json without creating or migrating v3', () => {
    const legacyDir = path.join(workspaceDir, '.pd');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyPath = path.join(legacyDir, 'codex-ingestion-consent.json');
    const legacyBody = JSON.stringify({
      decision: 'granted',
      disclosureVersion: 'g2a-2026-08-28',
      decidedAt: '2026-09-06T00:00:00Z',
      decidedVia: 'pd_codex_setup',
      schemaVersion: '2',
    });
    fs.writeFileSync(legacyPath, legacyBody, 'utf8');

    const read = readConversationIngestionConsent(workspaceDir, 'codex');
    expect(read).toEqual({ ok: true, existed: false, record: null });
    expect(fs.existsSync(getConversationIngestionConsentPath(workspaceDir))).toBe(false);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyBody);
  });
});

describe('conversation-ingestion consent ledger v3 — host-keyed slots', () => {
  it('keeps per-host slots independent in ONE file', () => {
    const codex = recordConversationIngestionConsent(workspaceDir, 'codex', { decision: 'granted', decidedVia: 'pd_codex_setup', disclosureVersion: 'g2a-2026-08-28' });
    const wb = recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
      decision: 'granted',
      decidedVia: 'owner_directive',
      disclosureVersion: 'pri-1171-2026-11-11',
      evidenceRef: 'PRI-1171 SPEC 修订记录 2026-11-11',
    });
    expect(codex.ok).toBe(true);
    expect(wb.ok).toBe(true);
    expect(readConversationIngestionConsent(workspaceDir, 'codex')).toMatchObject({ ok: true, existed: true, record: { decision: 'granted', decidedVia: 'pd_codex_setup' } });
    const wbRead = readConversationIngestionConsent(workspaceDir, 'workbuddy');
    expect(wbRead).toMatchObject({ ok: true, existed: true });
    if (wbRead.ok) {
      expect(wbRead.record?.evidenceRef).toBe('PRI-1171 SPEC 修订记录 2026-11-11');
      expect(wbRead.record?.disclosureVersion).toBe('pri-1171-2026-11-11');
    }
    // Overwriting workbuddy leaves codex intact.
    recordConversationIngestionConsent(workspaceDir, 'workbuddy', { decision: 'revoked', decidedVia: 'owner_directive', disclosureVersion: 'pri-1171-2026-11-11', evidenceRef: 'manual revoke test' });
    expect(readConversationIngestionConsent(workspaceDir, 'codex')).toMatchObject({ ok: true, existed: true, record: { decision: 'granted' } });
    expect(readConversationIngestionConsent(workspaceDir, 'workbuddy')).toMatchObject({ ok: true, record: { decision: 'revoked' } });
    // openclaw slot still absent.
    expect(readConversationIngestionConsent(workspaceDir, 'openclaw')).toEqual({ ok: true, existed: false, record: null });
  });

  it('owner_directive requires an evidenceRef; disclosureVersion is mandatory (consent binds to a disclosure)', () => {
    const noRef = recordConversationIngestionConsent(workspaceDir, 'workbuddy', { decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'd1' });
    expect(noRef.ok).toBe(false);
    if (!noRef.ok) expect(noRef.reason).toContain('evidenceRef');
    const noDisclosure = recordConversationIngestionConsent(workspaceDir, 'codex', { decision: 'granted', decidedVia: 'pd_codex_setup' });
    expect(noDisclosure.ok).toBe(false);
    if (!noDisclosure.ok) expect(noDisclosure.reason).toContain('disclosureVersion');
  });

  it('a malformed v3 ledger blocks writes instead of being clobbered (rc-3)', () => {
    fs.mkdirSync(path.dirname(getConversationIngestionConsentPath(workspaceDir)), { recursive: true });
    fs.writeFileSync(getConversationIngestionConsentPath(workspaceDir), '{broken', 'utf8');
    const written = recordConversationIngestionConsent(workspaceDir, 'workbuddy', { decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'd', evidenceRef: 'x' });
    expect(written.ok).toBe(false);
    if (!written.ok) expect(written.reason).toMatch(/^conversation_ingestion_consent_malformed/);
  });

  it('derive state mapping stays interpretable for every flag×record combination', () => {
    const rec = { decision: 'granted' as const, disclosureVersion: 'd', decidedAt: '2026-11-11T00:00:00Z', decidedVia: 'owner_directive' as const, evidenceRef: 'r', schemaVersion: CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION };
    expect(deriveConversationIngestionConsentState(rec, true)).toBe('granted');
    expect(deriveConversationIngestionConsentState({ ...rec, decision: 'revoked' }, true)).toBe('revoked');
    expect(deriveConversationIngestionConsentState(null, false)).toBe('not_present');
    expect(deriveConversationIngestionConsentState(null, true)).toBe('flag_on_without_grant');
  });
});
