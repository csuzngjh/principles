/**
 * Active in-flight update transactions vs crashed recovery alarms.
 *
 * A non-terminal transaction journal whose progress sidecar was updated
 * recently is actively running right now — NOT a crashed update requiring
 * manual recovery. `/api/update/recovery` surfaces it in `activeTransactions`
 * so the Console can reattach across tab switches or refreshes without
 * flashing a recovery alarm. Once the sidecar goes stale (> 120s), the
 * transaction falls back into `unfinished` and `needsRecovery: true`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';

const mocks = vi.hoisted(() => ({ fakeHome: '' }));
vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: () => mocks.fakeHome,
}));
import { handleUpdateTransactionRoute } from '../../../src/server/routes/update-transaction.js';

function writeJournal(home: string, transactionId: string, lines: Array<Record<string, unknown>>): void {
  const transactionsDir = path.join(home, '.pd', 'transactions');
  fs.mkdirSync(transactionsDir, { recursive: true });
  const digest = 'a'.repeat(64);
  const body = lines.map((line) => `${JSON.stringify({ releaseMetadataDigest: digest, ...line })}\n`).join('');
  fs.writeFileSync(path.join(transactionsDir, `${transactionId}.jsonl`), body, 'utf8');
}

function writeProgress(home: string, transactionId: string, payload: Record<string, unknown>): void {
  const transactionsDir = path.join(home, '.pd', 'transactions');
  fs.mkdirSync(transactionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(transactionsDir, `${transactionId}.progress.json`),
    `${JSON.stringify({ schemaVersion: 1, transactionId, ...payload })}\n`,
    'utf8',
  );
}

interface RecoveryResponseData {
  needsRecovery: boolean;
  activeTransactions: Array<{
    transactionId: string;
    lastState: string | null;
    terminal: boolean;
    serverPid?: number;
    handover?: string;
    progress?: { at: string; step?: string; bytesReceived?: number; bytesTotal?: number } | null;
  }>;
  unfinished: Array<{ transactionId: string }>;
}

describe('/api/update/recovery active transaction classification', () => {
  let home: string;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let savedHome: string | undefined;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-recovery-active-'));
    mocks.fakeHome = home;
    savedHome = process.env.HOME;
    process.env.HOME = home;
    server = createServer((req, res) => {
      void (async () => {
        if (req.url === '/api/update/recovery') {
          await handleUpdateTransactionRoute(req, res, '/recovery');
          return;
        }
        res.statusCode = 404;
        res.end();
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (fs.existsSync(home)) fs.rmSync(home, { recursive: true, force: true });
  });

  async function getRecovery(): Promise<RecoveryResponseData> {
    const response = await fetch(`${base}/api/update/recovery`);
    const body = (await response.json()) as { success: boolean; data: RecoveryResponseData };
    expect(body.success).toBe(true);
    return body.data;
  }

  it('places a non-terminal transaction with a fresh progress sidecar in activeTransactions without triggering needsRecovery', async () => {
    const txid = 'update-1793533600100-aaaa1111';
    const nowIso = new Date().toISOString();
    writeJournal(home, txid, [
      { at: nowIso, from: null, to: 'planned', transactionId: txid, releaseId: 'r1', productVersion: '2.14.1', generation: 2 },
    ]);
    writeProgress(home, txid, {
      at: nowIso,
      step: 'Downloading the release asset…',
      bytesReceived: 1024,
      bytesTotal: 4096,
    });

    const data = await getRecovery();
    expect(data.needsRecovery).toBe(false);
    expect(data.unfinished).toHaveLength(0);
    expect(data.activeTransactions).toHaveLength(1);
    expect(data.activeTransactions[0]).toMatchObject({
      transactionId: txid,
      lastState: 'planned',
      terminal: false,
      progress: {
        step: 'Downloading the release asset…',
        bytesReceived: 1024,
        bytesTotal: 4096,
      },
    });
    expect(typeof data.activeTransactions[0]?.serverPid).toBe('number');
  });

  it('falls back to unfinished + needsRecovery once the progress sidecar goes stale', async () => {
    const txid = 'update-1793533600101-bbbb2222';
    const staleIso = new Date(Date.now() - 5 * 60_000).toISOString();
    writeJournal(home, txid, [
      { at: staleIso, from: null, to: 'planned', transactionId: txid, releaseId: 'r1', productVersion: '2.14.1', generation: 2 },
    ]);
    writeProgress(home, txid, {
      at: staleIso,
      step: 'Downloading the release asset…',
      bytesReceived: 1024,
      bytesTotal: 4096,
    });

    const data = await getRecovery();
    expect(data.activeTransactions).toHaveLength(0);
    expect(data.needsRecovery).toBe(true);
    expect(data.unfinished).toHaveLength(1);
    expect(data.unfinished[0]?.transactionId).toBe(txid);
  });
});
