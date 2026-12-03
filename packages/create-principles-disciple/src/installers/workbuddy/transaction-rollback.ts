import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, cpSync, writeFileSync, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { atomicReplaceTextFile, AtomicReplaceConflictError, errnoCode } from '../../utils/config-file-io.js';
import { workbuddyCacheVersionDir, type WorkbuddyPaths } from './paths-and-json.js';

// ─── Install transaction compensation (2026-11-07) ──────────────────────────
/**
 * The registration transaction inside directWriteRegistration covers only the
 * cache + settings + registry commit. Every LATER stage (governance workspace
 * init, runtime profile, install manifest, governance flags) previously
 * failed LOUD but left the just-completed registration in place — a plugin
 * registered against a governance state that never materialized.
 *
 * The install transaction closes that gap: before the FIRST host-visible
 * mutation (registration), openWorkbuddyInstallTxn snapshots every PD-owned
 * mutation target (settings.json, installed_plugins.json, the incoming cache
 * version dir, ~/.pd/install.json, the governance config) as raw BYTES.
 * Each later stage records what it wrote; a post-registration failure restores
 * those snapshots in REVERSE WRITE ORDER under byte guards. A file that no
 * longer matches the exact bytes PD wrote is never restored; the original
 * snapshot is persisted to a recovery directory and the rollback reports
 * ROLLBACK_INCOMPLETE with those verifiable paths + SHA-256 values.
 *
 * CONCURRENCY LIMIT (explicit, not a CAS): read-then-rename is two syscalls.
 * A non-cooperating process can write between the final byte check and the
 * rename; portable filesystems expose no compare-and-swap rename, so that
 * window cannot be eliminated. We narrow it (re-check on every retry, re-check
 * moved cache payloads, quarantine-and-verify before deletion) and NEVER claim
 * a concurrent edit survived. When a conflict is observed we refuse, preserve
 * the original snapshot and tell the Owner to reconcile manually.
 *
 * The governance workspace DIRECTORY is never deleted: a fresh workspace
 * created by a failed attempt is preserved and reported (it may hold
 * runtime-init databases), matching the data-preservation guideline.
 */

interface WorkbuddyFileSnapshot {
  existed: boolean;
  /** Exact source bytes; text decoding would corrupt invalid UTF-8 host files. */
  bytes: Buffer | undefined;
}

interface WorkbuddyFileEvidenceRecord {
  originalPath: string;
  existed: boolean;
  snapshotFile?: string;
  sha256?: string;
}

interface WorkbuddyInstallTxn {
  /** Evidence dir for the pre-existing cache payload (kept on partial rollback). */
  readonly evidenceDir: string;
  /** Earliest observed bytes per path — the restore target. */
  readonly fileSnapshots: Map<string, WorkbuddyFileSnapshot>;
  /** Chronological list of paths PD wrote (deduped at restore time). */
  readonly writtenPaths: string[];
  /** The exact bytes PD last wrote on each path — the concurrency guard. */
  readonly lastWrittenBytes: Map<string, Buffer>;
  /** Lazily-created durable evidence for original file snapshots skipped by rollback. */
  fileEvidenceDir: string | undefined;
  readonly fileEvidenceRecords: WorkbuddyFileEvidenceRecord[];
  /** Atomic writer used at the rollback commit boundary (production + test seam). */
  readonly atomicReplace: typeof atomicReplaceTextFile;
  /** Cache rollback copy/rename boundary (production: node:fs). */
  readonly cacheOps: { copyDir: typeof cpSync; rename: typeof renameSync };
  readonly governanceDir: string;
  readonly governanceDirExistedBefore: boolean;
  /** Host registration must not be left pointing at a deleted cache. */
  readonly settingsPath: string;
  readonly registryPath: string;
  readonly cacheVersionDir: string | undefined;
  readonly cacheExisted: boolean;
  /** Copy of the pre-existing cache payload (undefined when absent or the snapshot copy failed). */
  cacheBackupDir: string | undefined;
  /** Digest of the pre-existing cache payload (verify the restore landed). */
  readonly cacheDigestBefore: string | undefined;
  /** Digest observed right after registration — the cache hash guard. */
  cacheDigestAfterRegistration: string | undefined;
}

function workbuddyDigestTree(root: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string, relative: string): void => {
    // Hash directory structure too: a new empty dir is a concurrent write.
    // An unreadable subtree is UNPROVABLE, not a stable equal digest.
    hash.update('dir:' + relative + '\n');
    const entries: Dirent[] = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relative.length === 0 ? entry.name : relative + '/' + entry.name;
      const entryPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        // A symlink/junction is not followed, but its target string is part
        // of the identity of the cache, and must not be silently ignored.
        hash.update('link:' + rel + ':' + readlinkSync(entryPath) + '\n');
      } else if (entry.isDirectory()) {
        walk(entryPath, rel);
      } else if (entry.isFile()) {
        hash.update('file:' + rel + ':' + createHash('sha256').update(readFileSync(entryPath)).digest('hex') + '\n');
      } else {
        throw new Error('unsupported cache filesystem entry: ' + entryPath);
      }
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

/** Byte snapshot of one file (undefined bytes when absent). */
export function snapshotWorkbuddyFile(filePath: string): WorkbuddyFileSnapshot {
  try {
    return { existed: true, bytes: readFileSync(filePath) };
  } catch (error) {
    // Only ENOENT proves absence. EACCES/EISDIR and other read failures cannot
    // be converted to "new file": rollback would then delete Owner content.
    if (errnoCode(error) === 'ENOENT') return { existed: false, bytes: undefined };
    throw error;
  }
}

export function openWorkbuddyInstallTxn(
  p: WorkbuddyPaths,
  version: string,
  deps: {
    copyDir?: typeof cpSync;
    atomicReplace?: typeof atomicReplaceTextFile;
    cacheOps?: { copyDir: typeof cpSync; rename: typeof renameSync };
  } = {},
): { ok: true; txn: WorkbuddyInstallTxn } | { ok: false; reason: string; nextAction: string } {
  const snapshots = new Map<string, WorkbuddyFileSnapshot>();
  const governanceConfigPath = path.join(p.governanceDir, '.pd', 'config.yaml');
  const governanceDirExistedBefore = existsSync(p.governanceDir);
  try {
    for (const filePath of [p.settingsPath, p.registryPath, p.installManifestPath, governanceConfigPath]) {
      snapshots.set(filePath, snapshotWorkbuddyFile(filePath));
    }
  } catch (error) {
    return {
      ok: false,
      reason: 'workbuddy_transaction_snapshot_failed: cannot prove the previous host configuration before registration (' +
        (error instanceof Error ? error.message : String(error)) + '). No host registration or cache replacement was started; the PD marketplace staging files may already exist.',
      nextAction: 'Repair the unreadable host file or its permissions and retry; do not delete it to make the install proceed.',
    };
  }

  const versionDir = workbuddyCacheVersionDir(p.cachePluginRoot, version);
  let cacheExisted = false;
  let cacheDigestBefore: string | undefined;
  let cacheBackupDir: string | undefined;
  if (versionDir !== undefined && existsSync(versionDir)) {
    cacheExisted = true;
    try {
      cacheDigestBefore = workbuddyDigestTree(versionDir);
    } catch (error) {
      return {
        ok: false,
        reason: 'workbuddy_cache_snapshot_failed: cache cannot be fully read before upgrade (' +
          (error instanceof Error ? error.message : String(error)) + '); no cache replacement attempted.',
        nextAction: 'Repair or remove the unreadable cache entry only after preserving Owner data, then retry.',
      };
    }
    cacheBackupDir = path.join(path.dirname(path.resolve(p.cachePluginRoot)), `.pd-txn-backup-${process.pid}-${Date.now()}`);
    // 2026-11-08 P1 fix: for an UPGRADE (a pre-existing cache payload), the
    // backup is the rollback's only material. A backup that cannot be created
    // — or one whose CONTENT cannot be proven identical to the payload it
    // copied (content-level digest, not a mere existence/success check) —
    // REFUSES the whole upgrade BEFORE any cache replacement is attempted.
    // Returning without a usable backup used to let the install proceed and
    // later delete the current cache against a rollback it could not serve.
    // `deps.copyDir` is the same test seam class as deps.runCommand (real
    // boundary substitution; safety is proven by real file assertions).
    const copyDir = deps.copyDir ?? cpSync;
    let backupError: string | undefined;
    try {
      rmSync(cacheBackupDir, { recursive: true, force: true });
      copyDir(versionDir, cacheBackupDir, { recursive: true });
      if (workbuddyDigestTree(cacheBackupDir) !== cacheDigestBefore) {
        backupError = 'the copied backup does not match the current payload (digest mismatch)';
      }
    } catch (error) {
      backupError = error instanceof Error ? error.message : String(error);
    }
    if (backupError !== undefined) {
      try { rmSync(cacheBackupDir, { recursive: true, force: true }); } catch { /* reported below */ }
      return {
        ok: false,
        reason: `workbuddy_cache_backup_failed: could not prove a restorable backup of the current cache payload ${versionDir} — ${backupError}. The upgrade was REFUSED before any replacement: the current payload and the host registration are untouched.`,
        nextAction: 'Free the storage / close the tools holding the plugin cache files, then re-run the installer. The previous plugin version remains installed and usable.',
      };
    }
  }

  return {
    ok: true,
    txn: {
      evidenceDir: cacheExisted
        ? (cacheBackupDir ?? '(pre-install backup unavailable)')
        : '(no pre-existing cache payload — fresh install)',
      fileSnapshots: snapshots,
      writtenPaths: [],
      lastWrittenBytes: new Map(),
      fileEvidenceDir: undefined,
      fileEvidenceRecords: [],
      atomicReplace: deps.atomicReplace ?? atomicReplaceTextFile,
      cacheOps: deps.cacheOps ?? { copyDir: cpSync, rename: renameSync },
      governanceDir: p.governanceDir,
      governanceDirExistedBefore,
      settingsPath: p.settingsPath,
      registryPath: p.registryPath,
      cacheVersionDir: versionDir,
      cacheExisted,
      cacheBackupDir,
      cacheDigestBefore,
      cacheDigestAfterRegistration: undefined,
    },
  };
}

/** Record a successful PD write (rc-7: current state, not a prior iteration). */
export function recordWorkbuddyTxnWrite(
  txn: WorkbuddyInstallTxn,
  filePath: string,
  bytesAfterWrite: string | Uint8Array,
): void {
  if (!txn.writtenPaths.includes(filePath)) txn.writtenPaths.push(filePath);
  txn.lastWrittenBytes.set(filePath, Buffer.from(bytesAfterWrite));
}

/** After registration committed, pin the guard baselines PD must restore against.
 *
 * Known limit (documented, accepted): the baselines are pinned by reading the
 * files right after registration. Within this process the read is synchronous
 * with the write (no yield point), so only a CROSS-PROCESS host write landing
 * inside that sub-millisecond window can be pinned as "what PD wrote" — the
 * same unavoidable FS race class writeHostJsonFileProtected already accepts.
 * Every modification AFTER the pin is correctly detected by the guard. */
export function captureWorkbuddyPostRegistration(
  txn: WorkbuddyInstallTxn,
  p: WorkbuddyPaths,
  mode: 'engine' | 'direct-write' | 'already-registered',
): void {
  // A no-op registration did not write any host files/cache. In particular,
  // never attribute a concurrent Owner edit to PD and roll it back.
  if (mode === 'already-registered') {
    txn.cacheDigestAfterRegistration = txn.cacheDigestBefore;
    return;
  }
  for (const filePath of [p.settingsPath, p.registryPath]) {
    const before = txn.fileSnapshots.get(filePath);
    const after = snapshotWorkbuddyFile(filePath);
    if (after.existed && after.bytes !== undefined &&
      (!before?.existed || before.bytes === undefined || !after.bytes.equals(before.bytes))) {
      recordWorkbuddyTxnWrite(txn, filePath, after.bytes);
    }
  }
  if (txn.cacheVersionDir !== undefined && existsSync(txn.cacheVersionDir)) {
    txn.cacheDigestAfterRegistration = workbuddyDigestTree(txn.cacheVersionDir);
  }
}

function preserveWorkbuddyFileSnapshot(
  txn: WorkbuddyInstallTxn,
  filePath: string,
): { ok: true; directory: string } | { ok: false; reason: string } {
  const snapshot = txn.fileSnapshots.get(filePath);
  if (snapshot === undefined) return { ok: false, reason: 'no original snapshot was recorded' };
  try {
    if (txn.fileEvidenceDir === undefined) {
      mkdirSync(path.dirname(txn.settingsPath), { recursive: true });
      txn.fileEvidenceDir = mkdtempSync(path.join(path.dirname(txn.settingsPath), '.pd-workbuddy-recovery-'));
    }
    let record = txn.fileEvidenceRecords.find((item) => item.originalPath === filePath);
    if (record === undefined) {
      record = { originalPath: filePath, existed: snapshot.existed };
      if (snapshot.existed && snapshot.bytes !== undefined) {
        const snapshotName = createHash('sha256').update(filePath).digest('hex') + '.bin';
        const snapshotFile = path.join(txn.fileEvidenceDir, snapshotName);
        writeFileSync(snapshotFile, snapshot.bytes, { flag: 'wx', mode: 0o600 });
        record.snapshotFile = snapshotFile;
        record.sha256 = createHash('sha256').update(snapshot.bytes).digest('hex');
      }
      txn.fileEvidenceRecords.push(record);
    }
    writeFileSync(
      path.join(txn.fileEvidenceDir, 'manifest.json'),
      JSON.stringify({ format: 'pd-workbuddy-file-recovery-v1', records: txn.fileEvidenceRecords }, null, 2) + '\n',
      'utf-8',
    );
    return { ok: true, directory: txn.fileEvidenceDir };
  } catch (error) {
    return {
      ok: false,
      reason: 'could not persist the original file snapshot (' + (error instanceof Error ? error.message : String(error)) + ')',
    };
  }
}

/** Restore one file snapshot under a byte guard. Returns an error detail or undefined. */
function restoreWorkbuddyFileSnapshot(txn: WorkbuddyInstallTxn, filePath: string): string | undefined {
  const snapshot = txn.fileSnapshots.get(filePath);
  if (snapshot === undefined) return undefined; // never tracked — not ours to touch
  const expected = txn.lastWrittenBytes.get(filePath);
  if (expected === undefined) return undefined; // PD never wrote it in this txn — nothing to undo

  const evidenceNote = (): string => {
    const evidence = preserveWorkbuddyFileSnapshot(txn, filePath);
    return evidence.ok
      ? '; original snapshot preserved at ' + evidence.directory
      : '; ' + evidence.reason;
  };

  let current: WorkbuddyFileSnapshot;
  try {
    current = snapshotWorkbuddyFile(filePath);
  } catch (error) {
    return filePath + ': unreadable during rollback (' +
      (error instanceof Error ? error.message : String(error)) + ')' + evidenceNote();
  }
  if (current.existed !== true || current.bytes === undefined || !current.bytes.equals(expected)) {
    return filePath + ': changed after PD wrote it (concurrent modification) — restore skipped to avoid clobbering' + evidenceNote();
  }
  if (snapshot.existed && snapshot.bytes !== undefined && current.bytes.equals(snapshot.bytes)) return undefined;
  try {
    if (!snapshot.existed || snapshot.bytes === undefined) {
      // Only a file that did NOT exist before this transaction may be removed.
      // Move the candidate out of the live path, RE-READ the moved bytes and
      // compare them to what PD wrote before deleting anything. This narrows
      // the check/delete race and keeps concurrent content instead of erasing
      // it. (The residual read-then-rename window is documented above.)
      const quarantine = filePath + '.pd-rollback-delete-' + process.pid + '-' + Date.now();
      renameSync(filePath, quarantine);
      const quarantinedBytes = readFileSync(quarantine);
      if (!quarantinedBytes.equals(expected)) {
        try {
          if (!existsSync(filePath)) {
            renameSync(quarantine, filePath);
            return filePath + ': changed during rollback; deletion refused and the concurrent content was returned to its live path' + evidenceNote();
          }
          return filePath + ': changed during rollback; deletion refused, the moved content is preserved at ' +
            quarantine + ' (a different file already occupies the live path)' + evidenceNote();
        } catch (restoreError) {
          return filePath + ': changed during rollback; deletion refused, the concurrent content is preserved at ' +
            quarantine + ' and could NOT be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) + ')' + evidenceNote();
        }
      }
      rmSync(quarantine, { force: true });
    } else {
      // Re-check the exact bytes at the atomic replacement boundary. A conflict
      // is not repaired by copying the old backup over the concurrent edit.
      // Routed through the txn seam so the read-then-rename boundary is
      // testable with a real, non-cooperating concurrent write.
      txn.atomicReplace(filePath, snapshot.bytes, undefined, {}, expected);
    }
    return undefined;
  } catch (error) {
    if (error instanceof AtomicReplaceConflictError) {
      return filePath + ': changed at the rollback commit boundary; restore refused to preserve the concurrent edit (' +
        error.message + ')' + evidenceNote();
    }
    return filePath + ': restore failed (' + (error instanceof Error ? error.message : String(error)) + ')' + evidenceNote();
  }
}

/** Restore the cache payload snapshot. Returns an error detail or undefined.
 *
 * 2026-11-08 P1 ordering fix — the restore NEVER deletes the current payload
 * before its replacement material is proven:
 *   1. the pre-install backup must EXIST,
 *   2. its content must digest-match the digest recorded at transaction open,
 *   3. the restore is staged into an isolated temp dir and the STAGED copy is
 *      digest-verified,
 *   4. only then is the current payload swapped out via renames (no window
 *      where the version dir is absent), and a failed second rename puts the
 *      current payload back in place.
 * A missing or corrupted backup REFUSES the destructive step: the current
 * payload is preserved as-is and the caller reports ROLLBACK_INCOMPLETE —
 * it never claims the previous version was restored. */
function restoreWorkbuddyCacheSnapshot(txn: WorkbuddyInstallTxn): string | undefined {
  if (txn.cacheVersionDir === undefined) return undefined;
  if (txn.cacheDigestAfterRegistration === txn.cacheDigestBefore && txn.cacheExisted) {
    // The registration left the cache byte-identical to its starting state:
    // an unrelated later cache change is not PD's to roll back.
    return undefined;
  }
  if (txn.cacheDigestAfterRegistration === undefined) {
    return txn.cacheExisted ? 'cache: post-registration digest missing — restore skipped' : undefined;
  }
  let currentDigest: string;
  try {
    currentDigest = existsSync(txn.cacheVersionDir) ? workbuddyDigestTree(txn.cacheVersionDir) : 'absent';
  } catch {
    return 'cache: unreadable during rollback';
  }
  if (currentDigest !== txn.cacheDigestAfterRegistration) {
    return 'cache: changed after PD wrote it (concurrent modification) — restore skipped to avoid clobbering';
  }
  // No-change short-circuit: an already-registered fast-path install (or any
  // run whose registration left the payload identical) has nothing to undo —
  // skip the destructive rm+cp cycle entirely instead of risking a healthy
  // cache on a no-op restore.
  if (currentDigest === txn.cacheDigestBefore) return undefined;
  try {
    if (txn.cacheExisted && txn.cacheDigestBefore !== undefined) {
      // 1+2. Verify the backup BEFORE touching the current payload.
      if (txn.cacheBackupDir === undefined) {
        return 'cache: pre-install backup missing — the CURRENT payload is preserved untouched; restore refused';
      }
      let backupDigest: string;
      try {
        backupDigest = workbuddyDigestTree(txn.cacheBackupDir);
      } catch {
        return 'cache: pre-install backup unreadable — the CURRENT payload is preserved untouched; restore refused';
      }
      if (backupDigest !== txn.cacheDigestBefore) {
        return 'cache: pre-install backup digest mismatch — the CURRENT payload is preserved untouched; restore refused';
      }
      // 3. Stage the replacement material in isolation and verify the staged copy.
      const cacheParent = path.dirname(path.resolve(txn.cacheVersionDir));
      const staging = path.join(cacheParent, `.pd-restore-${process.pid}-${Date.now()}`);
      try {
        rmSync(staging, { recursive: true, force: true });
        txn.cacheOps.copyDir(txn.cacheBackupDir, staging, { recursive: true });
        if (workbuddyDigestTree(staging) !== txn.cacheDigestBefore) {
          try { rmSync(staging, { recursive: true, force: true }); } catch { /* reported below */ }
          return 'cache: staged restore material failed verification — the CURRENT payload is preserved untouched; restore refused';
        }
      } catch (stagingError) {
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* reported below */ }
        return 'cache: staging the restore material failed (' + (stagingError instanceof Error ? stagingError.message : String(stagingError)) + ') — the CURRENT payload is preserved untouched; restore refused';
      }
      // 4. Swap via renames — the version dir is never absent: current → discard, staged → live.
      const discard = path.join(cacheParent, `.pd-discard-${process.pid}-${Date.now()}`);
      try {
        txn.cacheOps.rename(txn.cacheVersionDir, discard);
      } catch (setAsideError) {
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
        return 'cache: could not set the current payload aside (' + (setAsideError instanceof Error ? setAsideError.message : String(setAsideError)) + ') — the CURRENT payload is preserved untouched; restore refused';
      }
      // Re-hash the directory AFTER it has been moved out of the live path.
      // This catches a writer that changed the payload between the initial
      // digest and rename; do not discard or replace bytes that were not the
      // exact tree PD observed after registration.
      let movedDigest: string;
      try {
        movedDigest = workbuddyDigestTree(discard);
      } catch (error) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
        } catch (restoreError) {
          return 'cache: moved payload became unreadable during rollback (' +
            (error instanceof Error ? error.message : String(error)) +
            ') and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) +
            '); preserved at ' + discard;
        }
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
        return 'cache: moved payload became unreadable during rollback; current payload restored to its live path and replacement refused';
      }
      if (movedDigest !== txn.cacheDigestAfterRegistration) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
        } catch (restoreError) {
          return 'cache: payload changed during rollback and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) +
            '); concurrent payload preserved at ' + discard;
        }
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
        return 'cache: payload changed during rollback after the initial digest check; current payload restored to its live path and replacement refused';
      }
      try {
        txn.cacheOps.rename(staging, txn.cacheVersionDir);
      } catch (swapError) {
        // Best effort: put the current payload back in place, never leave the
        // version dir absent.
        try {
          txn.cacheOps.rename(discard, txn.cacheVersionDir);
          try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
          return 'cache: restore swap failed (' + (swapError instanceof Error ? swapError.message : String(swapError)) + ') — the CURRENT payload was recovered in place';
        } catch (recoverError) {
          return 'cache: restore swap failed (' + (swapError instanceof Error ? swapError.message : String(swapError)) + ') and the current payload could NOT be recovered in place (' + (recoverError instanceof Error ? recoverError.message : String(recoverError)) + '); the previous current payload is preserved at ' + discard;
        }
      }
      try { rmSync(discard, { recursive: true, force: true }); } catch { /* inert residue, named below if it matters */ }
      if (workbuddyDigestTree(txn.cacheVersionDir) !== txn.cacheDigestBefore) {
        return 'cache: restored payload digest mismatch — previous version may be unusable';
      }
      return undefined;
    } else {
      // Fresh install: PD created this payload, so removal is eligible — but
      // still never rmSync a LIVE tree blindly. Move it aside, re-hash the
      // moved tree and only delete the exact payload PD left there. A host
      // writer that added/changed files between the first digest and this step
      // is preserved and reported instead of silently erased.
      const cacheParent = path.dirname(path.resolve(txn.cacheVersionDir));
      const discard = path.join(cacheParent, `.pd-discard-${process.pid}-${Date.now()}`);
      renameSync(txn.cacheVersionDir, discard);
      let movedDigest: string;
      try {
        movedDigest = workbuddyDigestTree(discard);
      } catch (error) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
          return 'cache: moved payload became unreadable during rollback; deletion refused';
        } catch (restoreError) {
          return 'cache: moved payload became unreadable during rollback (' +
            (error instanceof Error ? error.message : String(error)) + ') and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) + '); preserved at ' + discard;
        }
      }
      if (movedDigest !== txn.cacheDigestAfterRegistration) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
          return 'cache: payload changed during rollback; current payload restored to its live path and deletion refused';
        } catch (restoreError) {
          return 'cache: payload changed during rollback and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) + '); concurrent payload preserved at ' + discard;
        }
      }
      try {
        rmSync(discard, { recursive: true, force: true });
      } catch (deleteError) {
        // No live path is missing data here — but never lose the bytes: put the
        // verified PD payload back where it was and report the residue.
        try { txn.cacheOps.rename(discard, txn.cacheVersionDir); } catch { /* preserved at discard, named below */ }
        return 'cache: could not delete the PD-created payload (' +
          (deleteError instanceof Error ? deleteError.message : String(deleteError)) +
          '); it was preserved at ' + discard;
      }
    }
    return undefined;
  } catch (error) {
    return 'cache: restore failed (' + (error instanceof Error ? error.message : String(error)) + ')';
  }
}

type WorkbuddyCacheEvidenceState =
  | { state: 'not-required' }
  | { state: 'available'; path: string }
  | { state: 'missing'; path?: string }
  | { state: 'unreadable'; path: string; detail: string }
  | { state: 'corrupt'; path: string };

function inspectWorkbuddyCacheEvidence(txn: WorkbuddyInstallTxn): WorkbuddyCacheEvidenceState {
  if (!txn.cacheExisted || txn.cacheDigestAfterRegistration === txn.cacheDigestBefore) {
    return { state: 'not-required' };
  }
  if (txn.cacheBackupDir === undefined || !existsSync(txn.cacheBackupDir)) {
    return { state: 'missing', ...(txn.cacheBackupDir !== undefined ? { path: txn.cacheBackupDir } : {}) };
  }
  try {
    if (txn.cacheDigestBefore === undefined || workbuddyDigestTree(txn.cacheBackupDir) !== txn.cacheDigestBefore) {
      return { state: 'corrupt', path: txn.cacheBackupDir };
    }
    return { state: 'available', path: txn.cacheBackupDir };
  } catch (error) {
    return {
      state: 'unreadable',
      path: txn.cacheBackupDir,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

interface WorkbuddyCompensation {
  /** True ONLY when every tracked surface was verified restored. */
  readonly complete: boolean;
  /** Operator-facing rollback outcome for the failure reason (rc-9). */
  readonly summary: string;
  /** Next action for the operator (manual recovery on partial rollback). */
  readonly nextAction: string;
  /** Governance-workspace disposition note (preserved / restored). */
  readonly governanceNote: string;
}

/** Reverse-order, byte-guarded restore of every surface this transaction touched.
 *
 * The write order is: registration (settings/registry + cache) → governance
 * init config → runtime profile → install manifest → governance flags.
 * `writtenPaths` is appended in that exact order, so the reverse loop below
 * restores the LATEST stages first. The cache belongs to the EARLIEST
 * (registration) stage and is therefore undone LAST — after the registration
 * files that point at it have been proven restorable. That dependency order
 * is deliberate: deleting/swapping a cache while a registration still points
 * at it would leave a dangling plugin, which is a worse outcome than a
 * strict timestamp reversal. */
export function compensateWorkbuddyInstall(txn: WorkbuddyInstallTxn, unprovenRegistration?: string): WorkbuddyCompensation {
  const errors: string[] = [];
  // When post-registration baselines could not be pinned, nothing may be
  // claimed as restored. Force a partial-rollback verdict (which also keeps
  // every evidence directory) instead of a false "fully restored".
  if (unprovenRegistration !== undefined) errors.push('registration: ' + unprovenRegistration);

  // 1. Later-stage file writes, reverse chronological (latest first), deduped.
  const seen = new Set<string>();
  for (let index = txn.writtenPaths.length - 1; index >= 0; index--) {
    const rawPath = txn.writtenPaths[index];
    if (rawPath === undefined) continue;
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    const filePath: string = rawPath;
    // The governance config inside a workspace CREATED by this attempt is
    // part of the preserved fresh workspace (never auto-deleted) — skip the
    // byte restore, report the preserved dir instead.
    if (filePath === path.join(txn.governanceDir, '.pd', 'config.yaml') && !txn.governanceDirExistedBefore) continue;
    const error = restoreWorkbuddyFileSnapshot(txn, filePath);
    if (error !== undefined) errors.push(error);
  }

  // 2. The registry is the pointer to the cache. If a concurrent host edit
  // blocked registry/settings recovery, deleting the cache would produce a
  // dangling registration. Preserve the cache and report partial rollback.
  const registrationRestoreFailed = errors.some((error) =>
    error.startsWith(txn.settingsPath + ':') || error.startsWith(txn.registryPath + ':'));
  if (registrationRestoreFailed) {
    errors.push('cache: preserved because host registration/settings could not be safely restored');
  } else {
    const cacheError = restoreWorkbuddyCacheSnapshot(txn);
    if (cacheError !== undefined) errors.push(cacheError);
  }

  // 3. Evidence retention: discard cache evidence only after every tracked
  //    surface is restored. A partial rollback keeps the backup and any
  //    original file snapshots needed for manual recovery.
  if (errors.length === 0 && txn.cacheBackupDir !== undefined) {
    try { rmSync(txn.cacheBackupDir, { recursive: true, force: true }); } catch { /* inert recovery copy; success state remains restored */ }
  }

  const cacheEvidence = inspectWorkbuddyCacheEvidence(txn);
  // Verifiable recovery evidence: every skipped original is listed with its
  // exact snapshot file and SHA-256, so the Owner can prove the bytes instead
  // of trusting a directory name. Records for files that did not exist before
  // the transaction carry no snapshot bytes by construction.
  const evidenceManifest = txn.fileEvidenceDir !== undefined
    ? path.join(txn.fileEvidenceDir, 'manifest.json')
    : undefined;
  const fileRecords = txn.fileEvidenceRecords.map((record) =>
    record.originalPath + (record.snapshotFile !== undefined && record.sha256 !== undefined
      ? ' -> ' + record.snapshotFile + ' (sha256=' + record.sha256 + ', existed=' + record.existed + ')'
      : ' (absent before install: PD-created file, no original bytes)'),
  );
  const fileEvidenceNote = txn.fileEvidenceDir !== undefined
    ? 'Original host-file snapshots preserved at ' + txn.fileEvidenceDir +
      ' (manifest ' + (evidenceManifest ?? 'unavailable') + '): ' +
      (fileRecords.length > 0 ? fileRecords.join(' | ') : 'no records') + '.'
    : '';
  const cacheEvidenceNote = cacheEvidence.state === 'available'
    ? 'Verified pre-install cache snapshot preserved at ' + cacheEvidence.path + '.'
    : cacheEvidence.state === 'missing'
      ? 'Pre-install cache snapshot is MISSING' + (cacheEvidence.path !== undefined ? ' at ' + cacheEvidence.path : '') + '; do not rely on a cache backup.'
      : cacheEvidence.state === 'corrupt'
        ? 'Pre-install cache snapshot is CORRUPT at ' + cacheEvidence.path + '; do not rely on it.'
        : cacheEvidence.state === 'unreadable'
          ? 'Pre-install cache snapshot is UNREADABLE at ' + cacheEvidence.path + ' (' + cacheEvidence.detail + '); do not rely on it.'
          : '';
  const evidenceNotes = [cacheEvidenceNote, fileEvidenceNote].filter((note) => note.length > 0).join(' ');

  const governanceNote = txn.governanceDirExistedBefore
    ? 'The pre-existing governance workspace was preserved (only PD flag/profile edits were eligible for rollback).'
    : 'The governance workspace created by this attempt is PRESERVED at ' + txn.governanceDir + ' (never auto-deleted; it may hold runtime-init databases) — remove it manually only after review or re-run the installer to complete initialization.';

  const complete = errors.length === 0;
  return {
    complete,
    summary: complete
      ? 'Previous cache and registration state restored.'
      : 'ROLLBACK_INCOMPLETE: ' + errors.join('; ') + (evidenceNotes.length > 0 ? '. ' + evidenceNotes : '. No verified recovery evidence is currently available.'),
    nextAction: complete
      ? 'Fix the reported cause and re-run the installer (idempotent).'
      : 'Do not treat the WorkBuddy plugin as installed or usable. ' +
        (cacheEvidence.state === 'available' ? 'The verified previous cache is at ' + cacheEvidence.path + '. ' : '') +
        (evidenceManifest !== undefined ? 'Original host-file snapshots with SHA-256 values and their manifest are at ' + evidenceManifest + ' (directory ' + txn.fileEvidenceDir + '). ' : '') +
        'If a required evidence set is missing, unreadable, or corrupt, do not attempt an automatic restore from it; reconcile the listed surfaces manually before re-running the installer. ' +
        'A concurrent write inside the final read-then-rename window cannot be ruled out on portable filesystems; verify each named file against its snapshot before treating the rollback as complete.',
    governanceNote,
  };
}
