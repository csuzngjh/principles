/**
 * PRI-664 — installer ↔ transaction journal integration (ADR-0024 D-2).
 *
 * Flow-level tests over install() using the same harness as installer.test.ts
 * (auto-mocked fs + mocked gateway control). The transaction journal module is
 * only PARTIALLY mocked: appendJournalTransition is a spy so tests can capture
 * the emitted transitions (journal-first ordering, terminal states, Tier-1
 * refusal) without touching the real ~/.pd directory.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { install } from '../src/installer.js';
import { checkOpenClawGateway, stopOpenClawGateway, restartOpenClawGateway } from '../src/utils/env.js';
import { setLanguage } from '../src/i18n.js';
import type { InstallOptions } from '../src/prompts.js';
import { appendJournalTransition, type JournalTransition } from '../src/update/transaction-journal.js';
import { productIdentityStampJson } from './helpers/payload-identity.js';

vi.mock('fs');
vi.mock('child_process', () => ({
  execFileSync: vi.fn(() => ''),
  execSync: vi.fn(() => ''),
}));
// These journal fixtures explicitly represent a fresh HOME with no installed
// host records. The generic existsSync mock models payload components, not
// host registration or legacy ledger files.
vi.mock('../src/installers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/installers/index.js')>()),
  detectInstalledHosts: vi.fn(() => []),
}));
vi.mock('../src/utils/env.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    checkOpenClawGateway: vi.fn(),
    stopOpenClawGateway: vi.fn(),
    restartOpenClawGateway: vi.fn(),
  };
});
// Capture journal appends; default no-op (fs is auto-mocked anyway).
vi.mock('../src/update/transaction-journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/update/transaction-journal.js')>();
  return {
    ...actual,
    appendJournalTransition: vi.fn(),
  };
});

const baseInstallOptions: InstallOptions = {
  language: 'en',
  mode: 'smart',
  // os.tmpdir(), not a literal '/tmp/...': install() refuses a POSIX-rooted
  // workspace pointer on win32 before the journalled step under test runs.
  workspaceDir: path.join(os.tmpdir(), 'pd-journal-test-ws'),
  channels: [],
  overwriteConfig: false,
  host: 'openclaw',
  stopGateway: false,
};

const PLUGIN_MANIFEST = JSON.stringify({
  name: 'principles-disciple',
  activation: { onCapabilities: ['hook'] },
});

// PRI-874: a real train payload carries the embedded product identity stamp
// (strict-parser content), so the mocked fixture answers the stamp probe with
// a VALID stamp whose productVersion matches the component manifests below.
const STAMP_CONTENT = productIdentityStampJson('1.74.1');

function capturedTransitions(): JournalTransition[] {
  return vi.mocked(appendJournalTransition).mock.calls.map((call) => call[1] as JournalTransition);
}

describe('install() transaction journal integration (ADR-0024 D-2)', () => {
  let savedLegacyNpmInstall: string | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    const realFs = await vi.importActual<typeof fs>('fs');
    vi.mocked(fs.lstatSync).mockImplementation((value) => {
      const file = String(value);
      return /(?:principle_training_state\.json|legacy-ledger-maintenance\.json|state\.db)$/.test(file) ? realFs.lstatSync(file) as never : undefined as never;
    });
    // Default: journal appends succeed as a recorded no-op (fs is auto-mocked).
    vi.mocked(appendJournalTransition).mockImplementation(() => undefined);
    savedLegacyNpmInstall = process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    // Legacy install path: skips the self-contained asset preflight, so the
    // flow reaches the journal gate directly (the subject under test).
    process.env.PD_ALLOW_LEGACY_NPM_INSTALL = '1';
    setLanguage('en');
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: false });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(fs.existsSync).mockReset();
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(fs.readdirSync).mockReset();
    vi.mocked(fs.renameSync).mockReset();
    if (savedLegacyNpmInstall === undefined) delete process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    else process.env.PD_ALLOW_LEGACY_NPM_INSTALL = savedLegacyNpmInstall;
    setLanguage('zh');
  });

  /** checkBuiltPlugin passes; plugin package.json carries the expected setupEntry. */
  function mockHappyFs(): void {
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const s = String(value);
      // No existing workspace PD state.
      if (s.endsWith(path.join('.pd', 'state.db'))) return false;
      // No existing install manifest → resolveInstallManifestHosts treats
      // current as undefined (fresh install) instead of re-reading it.
      if (s.endsWith('install.json')) return false;
      // Fresh HOME: no OpenClaw PD workspace declaration exists yet, so the
      // install-time preflight must see `absent` (not a syntactically valid
      // but workspace-less JSON that the auto-mock would invent).
      if (s.endsWith('principles-disciple.json')) return false;
      return true;
    });
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const filePath = String(value);
      if (filePath.endsWith('openclaw.plugin.json')) return PLUGIN_MANIFEST;
      if (filePath.endsWith(path.join('_release', 'product-identity.json'))) return STAMP_CONTENT;
      if (filePath.endsWith('install.json')) {
        throw new Error(`ENOENT: ${filePath}`);
      }
      return JSON.stringify({ name: 'pd-cli', version: '1.74.1', openclaw: { setupEntry: './dist/bundle.js' } });
    });
    vi.mocked(fs.readdirSync).mockReturnValue([]);
  }

  it('Tier-1: refuses to install (zero mutation) when the journal cannot be written', async () => {
    mockHappyFs();
    vi.mocked(appendJournalTransition).mockImplementation(() => {
      throw new Error('EACCES: ~/.pd/transactions is not writable');
    });

    const result = await install(baseInstallOptions, '/asset', { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^transaction_journal_unavailable:/);
    expect(result.error).toContain('Could not write the installation recovery record');
    expect(result.error).toContain('before changes were made');
    expect(result.reason).toContain('EACCES');
    expect(result.nextAction).toContain('disk space / permissions');
    expect(result.journal).toMatchObject({ degraded: true });
    // Journal-first guarantee: the refusal happens BEFORE the first mutation.
    expect(fs.renameSync).not.toHaveBeenCalled();
    expect(fs.cpSync).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it('records planned → failed when the backup rename throws (no backup, no rolled_back)', async () => {
    mockHappyFs();
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw new Error('EPERM: operation not permitted, rename locked');
    });

    const result = await install(baseInstallOptions, '/asset', { quiet: true });

    expect(result.success).toBe(false);
    // Journal-first ordering: 'planned' was recorded BEFORE the mutation attempt.
    const transitions = capturedTransitions();
    expect(transitions.map((t) => t.to)).toEqual(['planned', 'failed']);
    expect(transitions[0]).toMatchObject({ from: null, transactionId: expect.stringMatching(/^install-\d+-[0-9a-f]{8}$/) });
    expect(transitions[1]?.detail).toMatch(/EPERM/);
    // No backup existed -> no rolled_back (nothing was restored).
    expect(transitions.map((t) => t.to)).not.toContain('rolled_back');
    expect(result.journal).toMatchObject({ degraded: false });
  });

  it('records planned → failed → rolled_back when a post-backup step throws', async () => {
    // Everything happy EXCEPT the first component copy throws (cpSync EPERM),
    // which deterministically fails AFTER the backup rename succeeded
    // (hasBackup=true). The form-gate consults the same existsSync calls, so
    // the component tree must look complete for the flow to reach the copy
    // step (the old fixture hid the failure in the missing core/ dir, which
    // the form-gate now refuses before the journal gate).
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const s = String(value);
      if (s.endsWith('install.json')) return false;
      if (s.endsWith(path.join('.pd', 'state.db'))) return false;
      // Fresh HOME: the OpenClaw PD workspace declaration does not exist yet.
      if (s.endsWith('principles-disciple.json')) return false;
      return true;
    });
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const filePath = String(value);
      if (filePath.endsWith('openclaw.plugin.json')) return PLUGIN_MANIFEST;
      if (filePath.endsWith(path.join('_release', 'product-identity.json'))) return STAMP_CONTENT;
      if (filePath.endsWith('install.json')) throw new Error(`ENOENT: ${filePath}`);
      return JSON.stringify({ name: 'pd-cli', version: '1.74.1', openclaw: { setupEntry: './dist/bundle.js' } });
    });
    vi.mocked(fs.readdirSync).mockReturnValue([]);
    vi.mocked(fs.cpSync).mockImplementation(() => {
      throw new Error('EPERM: operation not permitted, copy locked');
    });

    const result = await install(baseInstallOptions, '/asset', { quiet: true });

    expect(result.success).toBe(false);
    const transitions = capturedTransitions();
    // `failed` and `rolled_back` are both terminal states; a journal file ends
    // at exactly ONE terminal state — a successful backup restore is a
    // rollback, not a failure.
    expect(transitions.map((t) => t.to)).toEqual(['planned', 'rolled_back']);
    expect(transitions[1]?.from).toBe('planned');
    // Every transition belongs to ONE transaction id (one journal file each).
    const ids = new Set(transitions.map((t) => t.transactionId));
    expect(ids.size).toBe(1);
    // All transitions share the payload identity fields.
    for (const t of transitions) {
      expect(t.releaseId).toMatch(/^bundled-1\.74\.1-[0-9a-f]{12}$/);
      expect(t.productVersion).toBe('1.74.1');
      expect(t.releaseMetadataDigest).toMatch(/^[a-f0-9]{64}$/);
      // PRI-664 review: provenance of the digest — this fixture DOES have an
      // asset manifest (existsSync true), so the whole-payload identity is used.
      expect(t.releaseMetadataDigestSource).toBe('manifest');
    }
    expect(result.journal).toMatchObject({ degraded: false });
  });

  it('writes each transaction to its own journal file under ~/.pd/transactions (D-6)', async () => {
    mockHappyFs();
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw new Error('EPERM: rename locked');
    });

    await install(baseInstallOptions, '/asset', { quiet: true });

    const paths = vi.mocked(appendJournalTransition).mock.calls.map((call) => String(call[0]));
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p).toMatch(/[\\/]\.pd[\\/]transactions[\\/]install-\d+-[0-9a-f]{8}\.jsonl$/);
    }
  });

  /**
   * PRI-874 review (P2): the pre-flight must refuse on EVERY identity-resolution
   * failure, not only the identity-CONTRACT class.
   *
   * Resolving the payload identity READS the payload, so an EACCES/EPERM/EBUSY
   * there is a real defect in the payload being installed — the same kind of
   * refusal the identity contract produces. Previously a non-`ProductIdentityError`
   * fell through the pre-flight, so the install flow continued: the gateway was
   * stopped and the workspace directory created, and only then did
   * beginInstallerJournal() fail. Same `reason` string, but the Owner was left
   * with a downed gateway and a stray directory — a recovery problem.
   *
   * The `reason` prefix is identical either way (the outer catch uses it too), so
   * this test pins the part that actually differs: the side effects. A gateway
   * that was RUNNING is configured here precisely so a fall-through would be
   * observable as a stop.
   */
  it('an I/O failure while resolving the payload identity refuses with zero side effects', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const s = String(value);
      if (s.endsWith(path.join('.pd', 'state.db'))) return false;
      if (s.endsWith('install.json')) return false;
      return true;
    });
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const filePath = String(value);
      // `_release/manifest.json` is what the resolver hashes first when present.
      if (filePath.endsWith(path.join('_release', 'manifest.json'))) {
        throw new Error(`EACCES: permission denied, open '${filePath}'`);
      }
      return JSON.stringify({ name: 'pd-cli', version: '1.74.1', openclaw: { setupEntry: './dist/bundle.js' } });
    });
    vi.mocked(fs.readdirSync).mockReturnValue([]);

    const result = await install(baseInstallOptions, '/asset', { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^install_failed_before_mutation: EACCES/);
    expect(typeof result.nextAction).toBe('string');
    // Zero side effects — the refusal happens BEFORE the install flow starts.
    expect(checkOpenClawGateway).not.toHaveBeenCalled();
    expect(stopOpenClawGateway).not.toHaveBeenCalled();
    expect(restartOpenClawGateway).not.toHaveBeenCalled();
    expect(fs.renameSync).not.toHaveBeenCalled();
    expect(fs.cpSync).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
  });
});
