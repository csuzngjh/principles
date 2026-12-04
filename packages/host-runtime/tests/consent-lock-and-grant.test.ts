import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import {
  grantConsentIfAbsent,
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
} from '../src/conversation-ingestion/consent.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-consent-lock-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('grantConsentIfAbsent and shared consent ledger lock (W1/W2)', () => {
  it('grants when absent and preserves sibling host slots', () => {
    const ws = makeWorkspace();
    const codexWrite = recordConversationIngestionConsent(ws, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'g2b-2026-11-12',
    });
    expect(codexWrite.ok).toBe(true);

    const wbGrant = grantConsentIfAbsent(ws, 'workbuddy', {
      decidedVia: 'pd_workbuddy_setup',
      disclosureVersion: 'wb-v1-2026-12-02',
    });
    expect(wbGrant.ok).toBe(true);
    if (wbGrant.ok) {
      expect(wbGrant.outcome).toBe('granted');
      expect(wbGrant.record.decision).toBe('granted');
    }

    const codexRead = readConversationIngestionConsent(ws, 'codex');
    expect(codexRead.ok).toBe(true);
    if (codexRead.ok) {
      expect(codexRead.record?.decision).toBe('granted');
      expect(codexRead.record?.decidedVia).toBe('pd_codex_setup');
    }
  });

  it('refuses to overwrite an existing revoked decision (preserved_revoked)', () => {
    const ws = makeWorkspace();
    const revoked = recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'revoked',
      decidedVia: 'pd_console',
      disclosureVersion: 'wb-v1-2026-12-02',
    });
    expect(revoked.ok).toBe(true);

    const retry = grantConsentIfAbsent(ws, 'workbuddy', {
      decidedVia: 'pd_workbuddy_setup',
      disclosureVersion: 'wb-v1-2026-12-02',
    });
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.outcome).toBe('preserved_revoked');
      expect(retry.record.decision).toBe('revoked');
    }

    const after = readConversationIngestionConsent(ws, 'workbuddy');
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.record?.decision).toBe('revoked');
    }
  });

  it('returns already_granted without clobbering an existing grant', () => {
    const ws = makeWorkspace();
    const first = grantConsentIfAbsent(ws, 'workbuddy', {
      decidedVia: 'pd_console',
      disclosureVersion: 'wb-v1-2026-12-02',
      decidedAt: '2026-12-02T10:00:00.000Z',
    });
    expect(first.ok).toBe(true);

    const second = grantConsentIfAbsent(ws, 'workbuddy', {
      decidedVia: 'pd_workbuddy_setup',
      disclosureVersion: 'wb-v1-2026-12-02',
      decidedAt: '2026-12-02T11:00:00.000Z',
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.outcome).toBe('already_granted');
      expect(second.record.decidedAt).toBe('2026-12-02T10:00:00.000Z');
      expect(second.record.decidedVia).toBe('pd_console');
    }
  });

  it('serializes concurrent grant and revoke writes without corrupting sibling host slots', async () => {
    const ws = makeWorkspace();
    const workerSource = `
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { recordConversationIngestionConsent } = await import('@principles/host-runtime');
        parentPort.postMessage({ ready: true });
        await new Promise((resolve) => parentPort.once('message', resolve));
        const result = recordConversationIngestionConsent(workerData.workspaceDir, workerData.hostKind, {
          decision: workerData.decision,
          decidedVia: 'pd_console',
          disclosureVersion: 'test-disclosure',
        });
        parentPort.postMessage({ done: true, result });
      })().catch((error) => parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) }));
    `;
    const makeWorker = (hostKind: string, decision: string) => new Worker(workerSource, {
      eval: true,
      workerData: { workspaceDir: ws, hostKind, decision },
    });
    const nextMessage = (worker: Worker) => new Promise<Record<string, unknown>>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => { if (code !== 0) reject(new Error(`worker exited with ${code}`)); });
    });

    for (let round = 0; round < 2; round += 1) {
      const workers = [
        makeWorker('workbuddy', 'granted'),
        makeWorker('workbuddy', 'revoked'),
        makeWorker('codex', 'granted'),
      ];
      await Promise.all(workers.map(nextMessage));
      workers.forEach((worker) => worker.postMessage('write'));
      const completed = await Promise.all(workers.map(nextMessage));
      for (const message of completed) {
        expect(message.error).toBeUndefined();
        expect((message.result as { ok?: boolean } | undefined)?.ok).toBe(true);
      }
      for (const worker of workers) await worker.terminate();
    }

    const codex = readConversationIngestionConsent(ws, 'codex');
    const workbuddy = readConversationIngestionConsent(ws, 'workbuddy');
    expect(codex.ok).toBe(true);
    expect(workbuddy.ok).toBe(true);
    if (codex.ok) expect(codex.record?.decision).toBe('granted');
    if (workbuddy.ok) {
      expect(workbuddy.record?.decision === 'granted' || workbuddy.record?.decision === 'revoked').toBe(true);
      expect(workbuddy.record?.disclosureVersion).toBe('test-disclosure');
    }
  });
});
