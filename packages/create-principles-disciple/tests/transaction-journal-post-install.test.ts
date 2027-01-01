/**
 * PRI-1376 — the per-host post-update guidance rides the transaction journal.
 *
 * The installer is the only process that holds the host install results; the
 * Console learns the per-host manual steps from the journal's `confirmed`
 * transition. These tests pin the REAL file round-trip (write → strict read):
 *
 * 1. A confirmed transition journaled WITH postInstall reads back verbatim
 *    (including the per-host entries the Console renders).
 * 2. A confirmed transition WITHOUT postInstall (legacy shape, or a run that
 *    produced no host guidance) reads back with the field ABSENT — never an
 *    empty placeholder.
 * 3. A malformed postInstall payload fails the strict read loudly (rc-3) —
 *    a half-written or tampered guidance must not render as guidance.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { journalInstallerTransition } from '../src/installer/journal.js';
import type { InstallerJournal } from '../src/installer/journal.js';
import { readTransactionJournal, readTransactionJournalForRecovery } from '../src/update/transaction-journal.js';
import type { PostInstallGuidance } from '../src/install-summary.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function newJournalPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-journal-post-install-'));
  tempDirs.push(dir);
  return path.join(dir, 'transactions', 'update-1-abcdef01.jsonl');
}

function journalHandle(journalPath: string): InstallerJournal {
  return {
    transactionId: 'update-1-abcdef01',
    journalPath,
    releaseId: `bundled-1.0.0-${'a'.repeat(12)}`,
    productVersion: '1.0.0',
    sourceCommit: null,
    productVersionSource: 'embedded',
    releaseMetadataDigest: 'a'.repeat(64),
    releaseMetadataDigestSource: 'signed_channel',
    generation: 7,
    degraded: false,
    lastState: null,
  };
}

const GUIDANCE: PostInstallGuidance = {
  hosts: [
    {
      hostId: 'codex',
      state: 'installed',
      restartRequired: true,
      restartHint: 'Start a new Codex session; trust the PD hooks.',
      verifyCommand: 'pd health --host codex --json',
    },
    {
      hostId: 'openclaw',
      state: 'installed',
      restartRequired: false,
      restartHint: 'the installer restarted the OpenClaw gateway automatically',
      verifyCommand: 'pd health --host openclaw --json',
    },
  ],
  mcpProbeCommand: 'pd mcp probe --json',
  cliCommand: 'pd',
};

describe('transaction journal carries postInstall guidance (PRI-1376)', () => {
  it('a confirmed transition with postInstall reads back verbatim', () => {
    const journalPath = newJournalPath();
    const journal = journalHandle(journalPath);
    journalInstallerTransition(journal, null, 'planned', 'host=codex mode=smart');
    journalInstallerTransition(journal, 'planned', 'confirmed', 'previous release retained; install complete', GUIDANCE);

    const transitions = readTransactionJournal(journalPath);
    expect(transitions).toHaveLength(2);
    expect(transitions[1]!.to).toBe('confirmed');
    expect(transitions[1]!.postInstall).toEqual(GUIDANCE);

    // The recovery reader (the one the Console route uses) surfaces it too.
    const recoveryRead = readTransactionJournalForRecovery(journalPath);
    expect(recoveryRead.tornTailDetected).toBe(false);
    const confirmed = recoveryRead.transitions[recoveryRead.transitions.length - 1];
    expect(confirmed?.to).toBe('confirmed');
    expect(confirmed?.postInstall).toEqual(GUIDANCE);
    expect(confirmed?.postInstall?.hosts[0]).toMatchObject({ hostId: 'codex', state: 'installed', restartRequired: true });
  });

  it('a confirmed transition without postInstall keeps the field absent (legacy shape)', () => {
    const journalPath = newJournalPath();
    const journal = journalHandle(journalPath);
    journalInstallerTransition(journal, null, 'planned', 'host=none mode=smart');
    journalInstallerTransition(journal, 'planned', 'confirmed', 'previous release retained; install complete');

    const transitions = readTransactionJournal(journalPath);
    expect(transitions[transitions.length - 1]!.to).toBe('confirmed');
    expect(Object.hasOwn(transitions[transitions.length - 1]!, 'postInstall')).toBe(false);
  });

  it('a malformed postInstall payload fails the strict read loudly (rc-3)', () => {
    const journalPath = newJournalPath();
    const journal = journalHandle(journalPath);
    journalInstallerTransition(journal, null, 'planned', 'host=codex mode=smart');
    journalInstallerTransition(journal, 'planned', 'confirmed', 'install complete');
    // Corrupt the confirmed line the way a half-write or tamper would: the
    // host entry carries no state.
    const raw = fs.readFileSync(journalPath, 'utf8').split('\n').filter((line) => line.length > 0);
    const confirmed = JSON.parse(raw[1]!) as Record<string, unknown>;
    confirmed.postInstall = { hosts: [{ hostId: 'codex', restartRequired: true, restartHint: null }] };
    fs.writeFileSync(journalPath, raw.map((line, index) => (index === 1 ? `${JSON.stringify(confirmed)}\n` : `${line}\n`)).join(''), 'utf8');

    expect(() => readTransactionJournal(journalPath)).toThrow(/postInstall/);
    expect(() => readTransactionJournalForRecovery(journalPath)).toThrow(/postInstall/);
  });
});
