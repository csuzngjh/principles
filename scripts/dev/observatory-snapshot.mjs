#!/usr/bin/env node
// Managed, short-lived child-process snapshot capture for the Observatory.
//
// The parent creates an exclusive managed temporary root under the worktree's
// `.tmp/observatory/` and points TMPDIR/TEMP/TMP at it. The child verifies
// that os.tmpdir() actually lands inside that managed root, then reuses the
// existing WAL-safe `snapshotPair` / `stageWalSnapshot` (copies only — the
// workspace originals are never opened with SQLite). After the child exits,
// the parent verifies the managed root is empty and removes it; any residue
// or a killed child is reported as `cleanup_failed` (exit 4 at the CLI).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { snapshotPair, SNAPSHOT_MAX_ATTEMPTS, SNAPSHOT_SKEW_MAX_MS } from './pipeline-funnel-snapshot.mjs';

export const SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024;

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function countResidual(dir) {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return 1;
    }
    for (const e of entries) {
      n++;
      if (e.isDirectory()) stack.push(path.join(d, e.name));
    }
  }
  return n;
}
function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* verified by the caller */
  }
}

export function createManagedRoot(parentDir) {
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(parentDir, 'snap-'));
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { mode: 0o700 });
  return { root, tmp };
}

export function verifyManagedRoot(tmpDir) {
  const residual = countResidual(tmpDir);
  return { residual, clean: residual === 0 };
}

function validateDb(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('unsafe_path');
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new Error('unsafe_path');
  if (st.size > SNAPSHOT_MAX_BYTES) throw new Error('read_limit');
  return st;
}

const SELF = fileURLToPath(import.meta.url);

// Child mode: verify the controlled temporary environment, capture the pair,
// emit one redacted metadata object, dispose both snapshots before exiting.
async function runWorker(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--state') args.state = argv[++i];
    else if (argv[i] === '--trajectory') args.trajectory = argv[++i];
  }
  try {
    const expected = process.env.PD_OBSERVATORY_TMP_ROOT;
    if (!expected) {
      console.log(JSON.stringify({ ok: false, reason: 'tmp_root_missing' }));
      return;
    }
    const realExpected = fs.realpathSync.native(expected);
    let realTmp;
    try {
      realTmp = fs.realpathSync.native(os.tmpdir());
    } catch {
      realTmp = path.resolve(os.tmpdir());
    }
    const tmpdirOk = realTmp === realExpected || isInside(realExpected, realTmp);
    if (!tmpdirOk) {
      console.log(JSON.stringify({ ok: false, reason: 'tmpdir_mismatch' }));
      return;
    }
    if (!args.state || !args.trajectory) {
      console.log(JSON.stringify({ ok: false, reason: 'invalid_arguments' }));
      return;
    }
    validateDb(args.state);
    validateDb(args.trajectory);
    const pair = snapshotPair(args.state, args.trajectory);
    try {
      const summarize = (staged) => ({
        capturedAt: staged.staged.capturedAt,
        mainSize: staged.staged.fingerprint.mainSize,
        walState: staged.staged.fingerprint.walState,
        attempts: staged.attempts,
      });
      console.log(
        JSON.stringify({
          ok: true,
          state: summarize(pair.state),
          trajectory: summarize(pair.trajectory),
          skewRetried: pair.skewRetried,
          skewMs: pair.skewExceededMs,
          skewExceeded: pair.skewExceededMs > SNAPSHOT_SKEW_MAX_MS,
        }),
      );
    } finally {
      pair.state.staged.dispose();
      pair.trajectory.staged.dispose();
    }
  } catch (err) {
    const code = err && err.message === 'wal_snapshot_failed' ? 'snapshot_failed' : err && err.message ? 'snapshot_failed' : 'snapshot_failed';
    console.log(JSON.stringify({ ok: false, reason: code }));
  }
}

// Parent mode: own the managed root for the entire child lifetime and verify
// cleanup on every exit path (normal, failure, timeout, crash).
export function runManagedSnapshot({
  workspaceRoot,
  stateDb,
  trajectoryDb,
  timeoutMs = 30000,
  workerPath = SELF,
} = {}) {
  try {
    validateDb(stateDb);
    validateDb(trajectoryDb);
  } catch (err) {
    return { ok: false, reason: err && err.message === 'read_limit' ? 'read_limit' : 'unsafe_path' };
  }
  const parent = path.join(workspaceRoot, '.tmp', 'observatory');
  const { root, tmp } = createManagedRoot(parent);
  let child;
  try {
    child = spawnSync(
      process.execPath,
      [workerPath, '--worker', '--state', stateDb, '--trajectory', trajectoryDb],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PD_OBSERVATORY_TMP_ROOT: tmp },
      },
    );
  } finally {
    // finally guarantees verification even if spawn itself throws synchronously
  }
  const residualInfo = verifyManagedRoot(tmp);
  const timedOut = child?.error && child.error.code === 'ETIMEDOUT';
  const killed = child?.signal !== null && child?.signal !== undefined;
  let parsed = null;
  if (typeof child?.stdout === 'string') {
    try {
      const line = child.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
      parsed = line ? JSON.parse(line) : null;
    } catch {
      parsed = null;
    }
  }
  if (!residualInfo.clean) {
    const err = new Error('cleanup_failed');
    err.residual = residualInfo.residual;
    throw err;
  }
  // Clean managed directory (verified empty); both dirs are this invocation's own.
  try {
    fs.rmdirSync(tmp);
    fs.rmdirSync(root);
  } catch {
    const err = new Error('cleanup_failed');
    err.residual = 1;
    throw err;
  }
  if (timedOut) return { ok: false, reason: 'timeout' };
  if (killed) return { ok: false, reason: 'child_killed' };
  if (child?.status !== 0 || !parsed) return { ok: false, reason: 'snapshot_failed' };
  return parsed;
}

export const SNAPSHOT_META = Object.freeze({
  maxAttempts: SNAPSHOT_MAX_ATTEMPTS,
  skewWindowMs: SNAPSHOT_SKEW_MAX_MS,
  maxBytes: SNAPSHOT_MAX_BYTES,
});

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv.includes('--worker')) {
  await runWorker(process.argv.slice(2).filter((a) => a !== '--worker'));
}
