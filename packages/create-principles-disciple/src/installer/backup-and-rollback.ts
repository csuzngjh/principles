import { existsSync, lstatSync, readdirSync, rmdirSync, statSync, mkdirSync, rmSync, cpSync, renameSync, readlinkSync, openSync, readSync, closeSync, type Dirent } from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { getOpenClawDir, getPdRuntimeDir, getPdRuntimeBackupsDir, getPluginExtDir, getPdBackupsDir } from '../mvp-config.js';
import { type HostSelection } from '../installers/index.js';
import { errnoCode } from '../utils/config-file-io.js';
import { deploysOpenClawPayload, installsOpenClaw } from './host-target.js';
import type { GlobalPdShimResult } from './plugin-and-shim-deployment.js';

export interface BackupResult {
  type: 'no_existing' | 'backed_up';
  backupDir: string | null;
  runtimeBackupDir?: string | null;
  /** The backed-up runtime had no extension entry before this deployment. */
  extensionWasAbsent?: true;
}

/**
 * Audit trail for explicit legacy backup relocation. Every moved path and
 * every structured failure is recorded — the installer reports both (rc-9:
 * degradation is observable, never silent).
 */
export interface LegacyBackupMigrationResult {
  movedFrom: string[];
  /** `source` is the ACTUAL preserved-in-place path (entry or unreadable dir) — the JSON consumer needs it to locate the original (Devin Round 4 #4). */
  failed: { name: string; source: string; reason: string }[];
}

/**
 * §8.4: why a symlink entry must NOT be renamed into the canonical backups
 * root, or null when the move is target-semantics-safe. A RELATIVE target
 * resolves against the link's own directory — renaming the link to a different
 * parent silently repoints it; an unreadable target is unjudgeable. Absolute
 * targets (and Windows junctions, whose readlink output is absolute) are safe.
 */
function symlinkMoveProblem(linkPath: string): string | null {
  let target: string;
  try {
    target = readlinkSync(linkPath);
  } catch (e) {
    return `symlink target unreadable: ${e instanceof Error ? e.message : String(e)}`;
  }
  return path.isAbsolute(target) ? null : `relative symlink target "${target}" would change meaning after the move`;
}

/**
 * Move legacy PD backup directories into the canonical host-neutral backups
 * root (<PD_HOME>/.pd/backups). This runs ONLY inside the explicit installer
 * flow — never on console startup, never during health checks.
 *
 * Two legacy locations are consolidated:
 *  1. `<openclawHome>/pd-backups` — the pre-layout OpenClaw-only backup root.
 *     Every entry (including unknown user files) is moved, preserving names;
 *     collisions get a deterministic `-<n>` suffix and the original under the
 *     old root is never overwritten. The old root itself is removed only when
 *     it became empty (its data now lives at the canonical root).
 *  2. `extensions/` siblings named ".pd-backup-<ts>" or
 *     "principles-disciple.backup.<ms>" — OpenClaw plugin discovery scans
 *     every extensions/ child directory, so those backups are discovered as
 *     duplicate principles-disciple plugins ("duplicate plugin id detected"
 *     on every gateway startup).
 *
 * Best-effort per entry (rc-9): a failed move keeps the original in place and
 * is reported; the run never fails because of it. Never recursively deletes a
 * directory that still contains data.
 *
 * Exported for real-filesystem tests (tests/backup-location.test.ts).
 */
export function migrateLegacyPdBackups(): LegacyBackupMigrationResult {
  const result: LegacyBackupMigrationResult = { movedFrom: [], failed: [] };
  const backupsDir = getPdBackupsDir();

  // 1. The legacy OpenClaw-only backups root. Unknown user files are moved
  //    verbatim — this root was the owner's backup storage, not plugin data.
  const legacyBackupsRoot = path.join(getOpenClawDir(), 'pd-backups');
  if (path.resolve(legacyBackupsRoot) !== path.resolve(backupsDir)) {
    let legacyEntries: Dirent[];
    try {
      legacyEntries = readdirSync(legacyBackupsRoot, { withFileTypes: true });
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        result.failed.push({ name: 'pd-backups', source: legacyBackupsRoot, reason: e instanceof Error ? e.message : String(e) });
      }
      legacyEntries = [];
    }
    // §8.4 (Devin Round 4 #2): a relative symlink's target may be a SIBLING
    // entry of the same root, and the migration moves every non-blocked entry
    // — preserving the link alone would strand it on a vacated target. The
    // provable-semantics contract cannot be met for that root, so the WHOLE
    // root is preserved in place (preservation over migration) with one
    // structured failure naming the blocking links.
    const blockingLinks = legacyEntries
      .filter((entry) => entry.isSymbolicLink() && symlinkMoveProblem(path.join(legacyBackupsRoot, entry.name)) !== null)
      .map((entry) => entry.name);
    if (blockingLinks.length > 0) {
      result.failed.push({
        name: 'pd-backups',
        source: legacyBackupsRoot,
        reason: `root preserved in place: contains relative symlink(s) whose target may live inside the root (${blockingLinks.join(', ')}) — migrating the other entries would repoint or strand them`,
      });
      return result;
    }
    let allMoved = true;
    for (const entry of legacyEntries) {
      const from = path.join(legacyBackupsRoot, entry.name);
      // §8.4: a symlink with a RELATIVE target resolves against its own
      // directory, so moving it to the canonical root (a different parent)
      // silently REPOINTS it — a migration that changes what the link means is
      // not a migration. Keep it in place and record a structured failure
      // instead of pretending success. Absolute targets survive a rename
      // unchanged and stay movable.
      if (entry.isSymbolicLink()) {
        const linkProblem = symlinkMoveProblem(from);
        if (linkProblem !== null) {
          allMoved = false;
          result.failed.push({ name: entry.name, source: from, reason: linkProblem });
          continue;
        }
      }
      let dest = path.join(backupsDir, entry.name);
      let suffix = 1;
      while (existsSync(dest)) {
        dest = path.join(backupsDir, `${entry.name}-${suffix}`);
        suffix += 1;
      }
      try {
        mkdirSync(backupsDir, { recursive: true });
        renameSync(from, dest);
        result.movedFrom.push(from);
      } catch (e) {
        allMoved = false;
        result.failed.push({ name: entry.name, source: from, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    // The old root is only removed when it is now provably empty — never a
    // recursive delete of data.
    if (allMoved) {
      try {
        rmdirSync(legacyBackupsRoot);
      } catch {
        // Kept intact when a move failed or a concurrent entry appeared.
      }
    }
  }

  // 2. Legacy extension siblings (both break OpenClaw plugin discovery).
  const extensionsDir = path.join(getOpenClawDir(), 'extensions');
  let entries: Dirent[];
  try {
    entries = readdirSync(extensionsDir, { withFileTypes: true });
  } catch (e) {
    if (errnoCode(e) !== 'ENOENT') {
      result.failed.push({ name: 'extensions', source: extensionsDir, reason: e instanceof Error ? e.message : String(e) });
    }
    return result;
  }
  const isLegacyName = (name: string): boolean =>
    name.startsWith('.pd-backup-') || /^principles-disciple\.backup\.\d+$/.test(name);
  for (const entry of entries) {
    if (!entry.isDirectory() || !isLegacyName(entry.name)) continue;
    let dest = path.join(backupsDir, entry.name);
    let suffix = 1;
    while (existsSync(dest)) {
      dest = path.join(backupsDir, `${entry.name}-${suffix}`);
      suffix += 1;
    }
    try {
      mkdirSync(backupsDir, { recursive: true });
      renameSync(path.join(extensionsDir, entry.name), dest);
      result.movedFrom.push(path.join(extensionsDir, entry.name));
    } catch (e) {
      result.failed.push({
        name: entry.name,
        source: path.join(extensionsDir, entry.name),
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return result;
}

/** Report the explicit migration outcome (rc-9) after the caller logs it. */
export function reportLegacyBackupMigration(result: LegacyBackupMigrationResult, backupsDir: string): void {
  if (result.movedFrom.length > 0) {
    logger.info(`Migrated ${result.movedFrom.length} legacy PD backup dir(s) into ${backupsDir}:`);
    for (const moved of result.movedFrom) logger.info(`  ${moved}`);
  }
  for (const failure of result.failed) {
    logger.warn(`Could not migrate legacy PD backup "${failure.name}": ${failure.reason}. The original is preserved; move it into ${backupsDir} manually.`);
  }
}

/**
 * P0-3 (SPEC v1.2 §17 / PRI-1070 comment §2): backup step failed midway and
 * the compensation (undo of the already-moved extension tree) ALSO failed —
 * the installer is holding the moved backup paths so the failure handler can
 * still restore them. Never silently dropped.
 */
export class BackupIntegrityError extends Error {
  readonly extensionBackupDir: string | null;
  readonly runtimeBackupDir: string | null;

  constructor(message: string, extensionBackupDir: string | null, runtimeBackupDir: string | null) {
    super(message);
    this.name = 'BackupIntegrityError';
    this.extensionBackupDir = extensionBackupDir;
    this.runtimeBackupDir = runtimeBackupDir;
  }
}

/** Streamed byte compare: one 1MiB chunk at a time, no whole-file buffering. */
function compareFileContent(sourcePath: string, copyPath: string, label: string): void {
  const CHUNK = 1024 * 1024;
  const sourceFd = openSync(sourcePath, 'r');
  // The copy may be unopenable (e.g. EACCES on the copy) AFTER the source is
  // already open — close the source before propagating, no fd leak.
  let copyFd: number;
  try {
    copyFd = openSync(copyPath, 'r');
  } catch (copyError) {
    closeSync(sourceFd);
    throw copyError;
  }
  try {
    const sourceBuf = Buffer.alloc(CHUNK);
    const copyBuf = Buffer.alloc(CHUNK);
    for (;;) {
      const sourceRead = readSync(sourceFd, sourceBuf, 0, CHUNK, null);
      const copyRead = readSync(copyFd, copyBuf, 0, CHUNK, null);
      if (sourceRead !== copyRead) {
        throw new Error(`copy verification failed: content length differs for "${label}"`);
      }
      if (sourceRead === 0) return;
      if (!sourceBuf.subarray(0, sourceRead).equals(copyBuf.subarray(0, copyRead))) {
        throw new Error(`copy verification failed: content differs for "${label}"`);
      }
    }
  } finally {
    closeSync(sourceFd);
    closeSync(copyFd);
  }
}

/**
 * §7.3 integrity gate for copy-based tree moves: the copy is only as good as
 * its verification, and "the directory exists" proves nothing. Walks BOTH
 * trees in lockstep and refuses when ANY of these diverge:
 *   - the relative entry set (missing or extra files/dirs either way);
 *   - entry TYPES (file vs directory vs symbolic link — cpSync semantics);
 *   - regular-file SIZES (covers empty files and large files cheaply);
 *   - regular-file CONTENT (streamed chunk compare — one pass per side, no
 *     whole-file buffering, no hash re-read of the copy);
 *   - symlink TARGETS (readlink — a retargeted link is different data).
 * Deliberately NOT compared: mtimes (cross-volume/FAT granularity noise) —
 * type+size+content is the integrity core; size equality plus content equality
 * on every file subsumes the file-count and byte-total invariants.
 * Returns the verified file count; throws a plain Error with the FIRST
 * mismatch (rc-3) so the caller aborts before touching any original.
 */
function verifyCopiedTree(source: string, copy: string): number {
  const sourceEntries = readdirSync(source, { withFileTypes: true });
  const copyEntries = readdirSync(copy, { withFileTypes: true });
  const byName = new Map(copyEntries.map((entry) => [entry.name, entry]));
  let verifiedFiles = 0;
  for (const sourceEntry of sourceEntries) {
    const copyEntry = byName.get(sourceEntry.name);
    if (copyEntry === undefined) {
      throw new Error(`copy verification failed: "${sourceEntry.name}" is missing from the copy of ${source}`);
    }
    byName.delete(sourceEntry.name);
    if (sourceEntry.isDirectory() !== copyEntry.isDirectory()
      || sourceEntry.isFile() !== copyEntry.isFile()
      || sourceEntry.isSymbolicLink() !== copyEntry.isSymbolicLink()) {
      throw new Error(`copy verification failed: entry type differs for "${sourceEntry.name}" between ${source} and ${copy}`);
    }
    const sourcePath = path.join(source, sourceEntry.name);
    const copyPath = path.join(copy, sourceEntry.name);
    if (sourceEntry.isDirectory()) {
      verifiedFiles += verifyCopiedTree(sourcePath, copyPath);
      continue;
    }
    if (sourceEntry.isSymbolicLink()) {
      const sourceTarget = readlinkSync(sourcePath);
      const copyTarget = readlinkSync(copyPath);
      if (sourceTarget !== copyTarget) {
        throw new Error(`copy verification failed: symlink target differs for "${sourceEntry.name}" (${sourceTarget} vs ${copyTarget})`);
      }
      continue;
    }
    const sourceStat = statSync(sourcePath);
    const copyStat = statSync(copyPath);
    if (sourceStat.size !== copyStat.size) {
      throw new Error(`copy verification failed: size differs for "${sourceEntry.name}" (${sourceStat.size} vs ${copyStat.size} bytes)`);
    }
    compareFileContent(sourcePath, copyPath, sourceEntry.name);
    verifiedFiles += 1;
  }
  const leftover = byName.keys().next();
  if (leftover.done !== true) {
    throw new Error(`copy verification failed: "${leftover.value}" exists only in the copy of ${source}`);
  }
  return verifiedFiles;
}

/**
 * Exported for real-filesystem tests (tests/backup-location.test.ts).
 */
export function backupExistingInstall(host: HostSelection = 'openclaw', includeOpenClawPayload = installsOpenClaw(host)): BackupResult {
  const extDir = getPluginExtDir();
  const runtimeDir = getPdRuntimeDir();
  const hasExt = includeOpenClawPayload && existsSync(extDir);
  const hasRuntime = existsSync(runtimeDir);
  // A runtime-only backup does not restore an extension that did not exist.
  // Record this only for a proven missing slot, not an unreadable/dangling one.
  const extensionWasAbsent = includeOpenClawPayload && !hasExt && hasRuntime
    && lstatSync(extDir, { throwIfNoEntry: false }) === undefined;
  if (includeOpenClawPayload && !installsOpenClaw(host) && !hasExt && hasRuntime && !extensionWasAbsent) {
    throw new Error(`Cannot back up the unresolved OpenClaw extension at ${extDir}.`);
  }
  if (!hasExt && !hasRuntime) return { type: 'no_existing', backupDir: null };

  // The backup must live OUTSIDE the extensions dir (see getPdBackupsDir):
  // OpenClaw plugin discovery scans every extensions/ child directory and
  // would discover the backup as a second principles-disciple plugin.
  const backupsDir = hasExt ? getPdBackupsDir() : getPdRuntimeBackupsDir();
  const timestamp = Date.now();
  const backupDir = hasExt ? path.join(backupsDir, `principles-disciple.backup.${timestamp}`) : null;
  const runtimeBackupDir = hasRuntime ? path.join(getPdRuntimeBackupsDir(), `runtime.backup.${timestamp}`) : null;
  let extMoved = false;
  try {
    mkdirSync(backupsDir, { recursive: true });
    if (backupDir) {
      try {
        renameSync(extDir, backupDir);
      } catch (renameError) {
        // OPENCLAW_STATE_DIR may live on a different volume than <PD_HOME>
        // (Devin review #2699-0002): rename is same-volume only. Fall back to
        // copy → VERIFY → remove, keeping the ORIGINAL until the copy is
        // proven complete (never a delete-first move, §7.1). A failed or
        // partial copy removes the partial backup dir and aborts BEFORE the
        // original is touched — an incomplete directory is never a valid
        // backup. A cleanup failure AFTER the verified copy is a different
        // state: the FULL backup exists, so BackupIntegrityError carries its
        // path out for the caller's restore machinery instead of a generic
        // error that would strand the moved tree (Devin review xc8K).
        if (errnoCode(renameError) !== 'EXDEV') throw renameError;
        logger.warn(`Extension dir and backups root are on different volumes; falling back to copy-based backup (rename EXDEV: ${extDir} → ${backupDir})`);
        try {
          // verbatimSymlinks: true copies each link AS-IS (target string
          // byte-identical) — with false, Node rewrites relative targets to
          // absolute paths, which (a) changes what the copied tree means and
          // (b) makes verifyCopiedTree's readlink comparison reject a CORRECT
          // copy (the installer's own core link is relative). Verbatim keeps
          // the copied tree's link semantics exactly the original's.
          cpSync(extDir, backupDir, { recursive: true, verbatimSymlinks: true });
          verifyCopiedTree(extDir, backupDir);
        } catch (copyError) {
          try {
            rmSync(backupDir, { recursive: true, force: true });
          } catch { /* partial-backup residue is inert: nothing references it yet */ }
          throw copyError;
        }
        try {
          rmSync(extDir, { recursive: true, force: true });
        } catch (cleanupError) {
          throw new BackupIntegrityError(
            `Cross-volume backup copy completed and verified (${backupDir}), but removing the original ${extDir} failed partway: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}. The COMPLETE backup is preserved — the install failure handler restores it over the residue.`,
            backupDir,
            null,
          );
        }
      }
      extMoved = true;
    }
    if (runtimeBackupDir) {
      mkdirSync(getPdRuntimeBackupsDir(), { recursive: true });
      renameSync(runtimeDir, runtimeBackupDir);
    }
    logger.info(`Backed up existing install to ${backupDir ?? runtimeBackupDir}`);
    return { type: 'backed_up', backupDir, runtimeBackupDir, ...(extensionWasAbsent ? { extensionWasAbsent: true } : {}) };
  } catch (e) {
    // BackupIntegrityError already carries the exact recovery state (full
    // backup path + what failed) — rethrow untouched, never re-wrapped into a
    // path-less generic error (Devin review xc8K).
    if (e instanceof BackupIntegrityError) throw e;
    // P0-3 (PRI-1070 comment §2): a PARTIAL backup (extension moved, runtime
    // move failed) used to escape with no path information — the caller then
    // ran restoreBackup(null, null), a no-op that silently stranded the moved
    // extension tree. Compensate first: put the moved tree back. Only when
    // even the compensation fails does the BackupIntegrityError carry the
    // moved paths out for the failure handler.
    if (extMoved && backupDir && existsSync(backupDir) && !existsSync(extDir)) {
      try {
        renameSync(backupDir, extDir);
      } catch (undoError) {
        throw new BackupIntegrityError(
          `Could not backup existing install at ${extDir}: ${e instanceof Error ? e.message : String(e)}; compensation ALSO failed: ${undoError instanceof Error ? undoError.message : String(undoError)}. The moved extension backup is preserved at ${backupDir} — re-running the installer will restore it.`,
          backupDir,
          null,
        );
      }
    }
    throw new Error(`Could not backup existing install at ${extDir}: ${e instanceof Error ? e.message : String(e)}. Aborting to prevent data loss — resolve the lock or rename manually and re-run.`, { cause: e });
  }
}

/** P0-3 (SPEC v1.2 §17): per-tree restore outcome — never one fuzzy boolean. */
export interface TreeRestoreResult {
  readonly tree: 'extension' | 'runtime';
  readonly status: 'restored' | 'no_backup' | 'failed';
  readonly detail?: string;
  /** Directories that MUST be preserved for a later manual/automatic retry. */
  readonly preservedDirs: readonly string[];
}

export interface RestoreBackupResult {
  readonly restored: boolean;
  readonly partial: boolean;
  readonly extension?: TreeRestoreResult;
  readonly runtime?: TreeRestoreResult;
  readonly error?: string;
}

/**
 * Move `from` onto `to` with a cross-volume fallback (Devin review #2699-0002,
 * hardened per §7.2 / Devin review xc8p): rename is same-volume only; on EXDEV
 * the copy completes in a UNIQUE STAGING DIRECTORY ON THE TARGET VOLUME, is
 * verified there, and only then renames (same-volume, atomic) onto the formal
 * target. A mid-copy failure leaves the FORMAL TARGET ABSENT — so the caller's
 * quarantine-undo still works and the host never reads a half-restored tree.
 * After the verified staging rename, source cleanup failure is a DEGRADED note,
 * never a failure of the (already complete) restore.
 * Returns a residue note when source cleanup failed (caller reports it).
 */
function moveTreeAside(from: string, to: string): string | null {
  let staging: string | null;
  try {
    renameSync(from, to);
    return null;
  } catch (renameError) {
    if (errnoCode(renameError) !== 'EXDEV') throw renameError;
  }
  logger.warn(`Cross-volume restore (rename EXDEV): staging copy ${from} → ${to}`);
  staging = `${to}.restore-staging.${Date.now()}`;
  try {
    // verbatimSymlinks: true — same link-semantics preservation as the backup
    // path above; a non-verbatim copy rewrites relative targets and then fails
    // its own verifyCopiedTree link comparison.
    cpSync(from, staging, { recursive: true, verbatimSymlinks: true });
    verifyCopiedTree(from, staging);
    // Copy verified → the atomic same-volume rename is the only remaining step.
    renameSync(staging, to);
  } catch (copyError) {
    if (staging !== null) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch (cleanupError) {
        logger.warn(`Restore staging residue left at ${staging} after a failed copy (best-effort cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}) — nothing references it; the formal target was never touched.`);
      }
    }
    throw copyError;
  }
  // The restore is COMPLETE (target holds verified bytes). Source cleanup is
  // best-effort: a locked file (EPERM) here must not fail the restore or undo
  // the quarantine swap — the leftover source is a harmless full copy of the
  // data that was just restored (§7.2: a cleanup failure reports DEGRADED).
  try {
    rmSync(from, { recursive: true, force: true });
  } catch (cleanupError) {
    const note = `source cleanup failed (source kept at ${from}): ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
    logger.warn(`Cross-volume restore completed; ${note}`);
    return note;
  }
  return null;
}

/**
 * Restore ONE tree rename-aside (P0-3, PRI-1070; SPEC v1.2 §17):
 *
 *   1. live target exists → rename it aside to `<target>.restore-quarantine.<ts>`
 *      (same-volume rename; NEVER a recursive delete — the R8 experiment
 *      proved a live process's mapped .node makes rmSync die with EPERM
 *      halfway through, while a directory rename succeeds).
 *   2. rename the backup onto the target (cross-volume: copy → verify → remove).
 *   3. success → best-effort delete of the quarantine (residue is reported,
 *      never fatal).
 *   step 2 failure → try to rename the quarantine back (undo the aside);
 *   if even that fails, BOTH the backup and the quarantine are reported in
 *   `preservedDirs` and nothing was destroyed (I-2).
 *
 * Idempotent: once the backup has landed, a re-run sees `no_backup` and the
 * already-restored tree stays in place.
 */
function restoreTreeAside(tree: 'extension' | 'runtime', backupDir: string | null, targetDir: string): TreeRestoreResult {
  if (!backupDir || !existsSync(backupDir)) {
    return { tree, status: 'no_backup', preservedDirs: [] };
  }
  let quarantine: string | null = null;
  try {
    if (existsSync(targetDir)) {
      try {
        quarantine = `${targetDir}.restore-quarantine.${Date.now()}`;
        renameSync(targetDir, quarantine);
      } catch (asideError) {
        // TOCTOU guard: if the aside rename reports ENOENT the target is in
        // fact already gone (e.g. handled concurrently) — there is nothing to
        // set aside, and the restore itself below remains correct.
        if ((asideError as { code?: string }).code !== 'ENOENT') throw asideError;
        quarantine = null;
      }
    }
    const sourceCleanupNote = moveTreeAside(backupDir, targetDir);
    let residue = sourceCleanupNote === null ? '' : `; ${sourceCleanupNote}`;
    if (quarantine !== null) {
      try {
        rmSync(quarantine, { recursive: true, force: true });
      } catch (e) {
        residue = `; quarantine residue left at ${quarantine} (${e instanceof Error ? e.message : String(e)})`;
      }
    }
    return { tree, status: 'restored', detail: residue.length > 0 ? `restored${residue}` : undefined, preservedDirs: [] };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    let undo = false;
    if (quarantine !== null && existsSync(quarantine) && !existsSync(targetDir)) {
      try {
        renameSync(quarantine, targetDir);
        undo = true;
      } catch {
        undo = false;
      }
    }
    const preserved: string[] = [backupDir];
    if (quarantine !== null && !undo) preserved.push(quarantine);
    return {
      tree,
      status: 'failed',
      detail: `restore failed: ${msg}; aside-undo=${undo ? 'ok (live tree back in place)' : 'failed'}`,
      preservedDirs: preserved,
    };
  }
}

/**
 * P0-3/P0-4: restore both trees with per-tree outcomes. `restored: true` only
 * when every tree is genuinely back (or had no backup to apply). A partial
 * restore is reported as such — never as success, never as rolled_back.
 */
export function restoreBackup(backupDir: string | null, runtimeBackupDir: string | null, removeCreatedExtension = false): RestoreBackupResult {
  const extDir = getPluginExtDir();
  const runtimeDir = getPdRuntimeDir();
  let extension = backupDir !== null || runtimeBackupDir !== null
    ? restoreTreeAside('extension', backupDir, extDir)
    : { tree: 'extension' as const, status: 'no_backup' as const, preservedDirs: [] };
  if (removeCreatedExtension && backupDir === null && runtimeBackupDir !== null) {
    try {
      rmSync(extDir, { recursive: true, force: true });
    } catch (error) {
      extension = { tree: 'extension', status: 'failed', detail: `Could not remove this install's new extension: ${String(error)}`, preservedDirs: [extDir] };
    }
  }
  const runtime = backupDir !== null || runtimeBackupDir !== null
    ? restoreTreeAside('runtime', runtimeBackupDir, runtimeDir)
    : { tree: 'runtime' as const, status: 'no_backup' as const, preservedDirs: [] };
  const restored = extension.status !== 'failed' && runtime.status !== 'failed';
  const partial = !restored;
  if (restored && (extension.status === 'restored' || runtime.status === 'restored')) {
    logger.info('Restored previous install from backup');
  } else if (partial) {
    logger.error(`Partial restore: extension=${extension.status} runtime=${runtime.status}`);
  }
  return {
    restored,
    partial,
    extension,
    runtime,
    ...(partial ? { error: `extension=${extension.status}${extension.detail ? ` (${extension.detail})` : ''}; runtime=${runtime.status}${runtime.detail ? ` (${runtime.detail})` : ''}; preserved=${[...extension.preservedDirs, ...runtime.preservedDirs].join(', ') || 'none'}` } : {}),
  };
}

/**
 * CP-6: remove the runtime trees a failed FRESH install deployed. Only called
 * when there is no pre-existing install (no backup) and a deployment step
 * already ran — every file under these roots was created by this run, so
 * removal cannot destroy anyone else's work. Best-effort: failures are
 * returned and surfaced in the operator message (rc-9), never thrown.
 */
export function cleanUnactivatedFreshInstall(): { removed: string[]; failed: { dir: string; error: string }[] } {
  const targets: string[] = [getPdRuntimeDir()];
  if (deploysOpenClawPayload()) targets.push(getPluginExtDir());
  const removed: string[] = [];
  const failed: { dir: string; error: string }[] = [];
  for (const dir of targets) {
    if (!existsSync(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (e) {
      failed.push({ dir, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { removed, failed };
}

/**
 * PRI-853 (SPEC §5 retention: "current + one previous"): after a committed
 * install the just-superseded backup set BECOMES the retained previous
 * release — it is kept on disk, and only OLDER retained sets are pruned so
 * the retention policy never grows without bound. Best-effort pruning; a
 * failed prune is non-fatal residue, never a loss of the retained previous.
 */
export function retainSupersededBackup(extensionBackupDir: string | null, runtimeBackupDir: string | null): void {
  const retainedSets: { root: string | null; prefix: string }[] = [
    { root: extensionBackupDir ? path.dirname(extensionBackupDir) : null, prefix: 'principles-disciple.backup.' },
    { root: runtimeBackupDir ? path.dirname(runtimeBackupDir) : null, prefix: 'runtime.backup.' },
  ];
  for (const set of retainedSets) {
    if (set.root === null || !existsSync(set.root)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(set.root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith(set.prefix))
        .sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      continue;
    }
    // entries[0] is the newest = the just-superseded previous release. Keep it.
    for (const stale of entries.slice(1)) {
      try {
        rmSync(path.join(set.root, stale.name), { recursive: true, force: true });
      } catch {
        // non-fatal residue; reported by the next doctor/audit pass
      }
    }
  }
}

/**
 * PRI-697 review P1: undo the global `pd` shim side effect when the
 * install transaction fails. Exactly the files THIS run created are
 * removed; PD-owned shims that already existed before the run (a
 * pre-existing install's global command) are left in place — rolling back
 * to the pre-run state, not to "no PD anywhere". Best-effort with every
 * residue named (rc-9); never throws.
 */
export function rollbackGlobalPdShim(record: GlobalPdShimResult): { removed: string[]; failed: string[] } {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const shimPath of record.createdPaths) {
    if (!existsSync(shimPath)) continue;
    try {
      rmSync(shimPath, { force: true });
      removed.push(shimPath);
    } catch (e) {
      failed.push(`${shimPath} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  if (failed.length > 0) {
    logger.warn(`Failed to remove global pd shim files created by this run: ${failed.join(', ')} — remove them manually.`);
  }
  return { removed, failed };
}
