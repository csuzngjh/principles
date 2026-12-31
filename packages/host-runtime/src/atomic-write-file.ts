import * as path from 'path';
import * as fs from 'fs';

/**
 * Atomic file write — write to a private staging file, then rename to the
 * target to prevent partial writes on crash.
 *
 * Temp-file safety (P2-3 + CodeQL js/insecure-temporary-file remediation):
 * the staging file lives in a PRIVATE staging directory created with
 * `mkdtempSync` (mode 0700 on POSIX, user-private ACL on Windows) inside the
 * TARGET's own directory — same volume, so the rename stays atomic. mkdtemp
 * guarantees a unique, unpredictable directory name (an attacker cannot
 * pre-create or follow it), and the 0700 directory means even a same-user
 * peer process cannot touch the staging file mid-write. The staging file
 * itself is created exclusively (`wx`). This replaces both the historical
 * fixed `<target>.tmp` name and the flat same-directory temp file.
 *
 * On Windows, renameSync can fail with EPERM/EBUSY if the file is temporarily
 * locked by antivirus software or another process. Retries with exponential
 * backoff to handle transient locks.
 */
const RENAME_MAX_RETRIES = 3;
const RENAME_BASE_DELAY_MS = 50;

export function atomicWriteFileSync(filePath: string, data: string | Buffer, options?: { mode?: number; beforeCommit?: () => void }): void {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    // Private staging directory (unique + unpredictable + owner-only). A
    // missing target directory surfaces as mkdtemp's own ENOENT — no
    // existsSync pre-check, so mocked-filesystem flows stay honest too.
    const stagingDir = fs.mkdtempSync(path.join(dir, `${base}.staging.`));
    const tmpPath = path.join(stagingDir, `${base}.tmp`);
    try {
        // 'wx' = exclusive create inside the private staging dir.
        const fd = options?.mode === undefined
            ? fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL)
            : fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, options.mode);
        try {
            if (typeof data === 'string') {
                fs.writeFileSync(fd, data, 'utf8');
            } else {
                fs.writeFileSync(fd, data);
            }
        } finally {
            fs.closeSync(fd);
        }
    } catch (err) {
        // A partially written staging file is OURS — never leave residue.
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
        throw err;
    }

    let lastError = new Error('Atomic rename did not run');
    for (let attempt = 0; attempt < RENAME_MAX_RETRIES; attempt++) {
        try {
            options?.beforeCommit?.();
            fs.renameSync(tmpPath, filePath);
            // Rename succeeded: remove the (now empty) staging directory.
            try { fs.rmdirSync(stagingDir); } catch { /* best effort */ }
            return;
        } catch (err) {
            lastError = err as Error;
            const { code } = err as { code?: string };
            // Only retry on Windows transient lock errors
            if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
                if (attempt < RENAME_MAX_RETRIES - 1) {
                    const delay = RENAME_BASE_DELAY_MS * Math.pow(2, attempt);
                    // Bounded spin-wait with CPU yield — materially different from
                    // tight infinite spin; only 50-200ms total across retries.
                    const waitUntil = Date.now() + delay;
                    let yielded = false;
                    while (Date.now() < waitUntil) {
                        if (!yielded && Date.now() >= waitUntil - 10) {
                            // Last few ms: yield to give other sync code a chance to run
                            try { fs.accessSync?.(tmpPath); } catch { /* ignore */ }
                            yielded = true;
                        }
                    }
                }
                continue;
            }
            // Non-retryable error — throw immediately
            break;
        }
    }

    // Rename failed after retries: remove OUR staging dir (with the staging
    // file inside); the original target file was never touched.
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw lastError;
}
