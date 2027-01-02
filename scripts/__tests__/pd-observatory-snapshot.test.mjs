import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { runManagedSnapshot, createManagedRoot, verifyManagedRoot } from '../dev/observatory-snapshot.mjs';
import { snapshotPair } from '../dev/pipeline-funnel-snapshot.mjs';

const dirs = [];
function mkWorkspace() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-snapshot-'));
  dirs.push(ws);
  fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'funnel'), { recursive: true });
  return {
    ws,
    stateDb: path.join(ws, '.pd', 'state.db'),
    trajectoryDb: path.join(ws, 'funnel', 'trajectory.db'),
    tmpRoot: path.join(ws, '.tmp', 'observatory'),
  };
}
function makeWalDb(dbPath, rows, keepOpen = true) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body TEXT)');
  const ins = db.prepare('INSERT INTO t(body) VALUES (?)');
  for (let i = 0; i < rows; i++) ins.run('row-' + i);
  if (!keepOpen) db.close();
  return db;
}
function fileSnapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === '.tmp') continue;
        walk(p);
      } else {
        out[path.relative(dir, p)] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
    }
  };
  walk(dir);
  return out;
}
function snapDirs(w) {
  return fs.existsSync(w.tmpRoot) ? fs.readdirSync(w.tmpRoot).filter((n) => n.startsWith('snap-')) : [];
}
function writeWorker(ws, name, body) {
  const p = path.join(ws, name);
  fs.writeFileSync(p, body);
  return p;
}
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('AC-09 / AC-19 · managed WAL snapshot reuse, cleanup and failure handling', () => {
  it('captures an active uncheckpointed WAL pair without modifying original files and removes the managed root', () => {
    const w = mkWorkspace();
    const s = makeWalDb(w.stateDb, 50);
    const t = makeWalDb(w.trajectoryDb, 25);
    try {
      const before = fileSnapshot(w.ws);
      const result = runManagedSnapshot({ workspaceRoot: w.ws, stateDb: w.stateDb, trajectoryDb: w.trajectoryDb });
      expect(result.ok).toBe(true);
      expect(result.state.walState).toBe('active');
      expect(result.trajectory.walState).toBe('active');
      expect(result.skewExceeded).toBe(false);
      expect(result.skewMs).toBeLessThanOrEqual(5000);
      expect(result.state.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(result.trajectory.capturedAt).toMatch(/Z$/);
      // original db and sidecars untouched: no created -shm/-journal, identical hashes
      const after = fileSnapshot(w.ws);
      expect(after).toEqual(before);
      // managed root verified empty and removed (parent may remain empty)
      expect(fs.existsSync(w.tmpRoot) ? fs.readdirSync(w.tmpRoot).filter((n) => n.startsWith('snap-')) : []).toEqual([]);
    } finally {
      s.close();
      t.close();
    }
  });

  it('keeps cleanup visible when a child crashes, times out or leaves residue; normal failure cleans up', () => {
    const w = mkWorkspace();
    makeWalDb(w.stateDb, 2).close();
    makeWalDb(w.trajectoryDb, 2).close();

    // child prints snapshot_failed, no residue → clean failure
    const failWorker = writeWorker(
      w.ws,
      'worker-fail.cjs',
      `console.log(JSON.stringify({ok:false,reason:'snapshot_failed'}));`,
    );
    const r1 = runManagedSnapshot({ workspaceRoot: w.ws, stateDb: w.stateDb, trajectoryDb: w.trajectoryDb, workerPath: failWorker });
    expect(r1).toEqual({ ok: false, reason: 'snapshot_failed' });
    expect(snapDirs(w)).toEqual([]);

    // residue in TMPDIR → cleanup_failed (even when the worker claims ok)
    const residueWorker = writeWorker(
      w.ws,
      'worker-residue.cjs',
      `const fs=require('fs'),path=require('path');fs.writeFileSync(path.join(process.env.TMPDIR,'leftover.bin'),'x');console.log(JSON.stringify({ok:true}));`,
    );
    let caught;
    try {
      runManagedSnapshot({ workspaceRoot: w.ws, stateDb: w.stateDb, trajectoryDb: w.trajectoryDb, workerPath: residueWorker });
    } catch (err) {
      caught = err;
    }
    expect(caught?.message).toBe('cleanup_failed');
    expect(caught.residual).toBeGreaterThan(0);
    // the residue is left for the caller to observe, not silently hidden
    const residueDirs = fs.readdirSync(w.tmpRoot).filter((n) => n.startsWith('snap-'));
    expect(residueDirs.length).toBeGreaterThan(0);
    fs.rmSync(w.tmpRoot, { recursive: true, force: true });

    // child crashes after writing into TMPDIR → cleanup_failed
    const crashWorker = writeWorker(
      w.ws,
      'worker-crash.cjs',
      `const fs=require('fs'),path=require('path');fs.writeFileSync(path.join(process.env.TMPDIR,'crash-leftover.bin'),'x');process.exit(7);`,
    );
    expect(() =>
      runManagedSnapshot({ workspaceRoot: w.ws, stateDb: w.stateDb, trajectoryDb: w.trajectoryDb, workerPath: crashWorker }),
    ).toThrow('cleanup_failed');
    fs.rmSync(w.tmpRoot, { recursive: true, force: true });

    // child crashes without staging anything → explicit failure, root removed
    const cleanCrash = writeWorker(w.ws, 'worker-clean-crash.cjs', `process.exit(7);`);
    const r2 = runManagedSnapshot({ workspaceRoot: w.ws, stateDb: w.stateDb, trajectoryDb: w.trajectoryDb, workerPath: cleanCrash });
    expect(r2).toEqual({ ok: false, reason: 'snapshot_failed' });
    expect(snapDirs(w)).toEqual([]);

    // timed-out child → bounded wait, no residue, root removed
    const hangWorker = writeWorker(w.ws, 'worker-hang.cjs', `setInterval(()=>{},1000);`);
    const r3 = runManagedSnapshot({
      workspaceRoot: w.ws,
      stateDb: w.stateDb,
      trajectoryDb: w.trajectoryDb,
      workerPath: hangWorker,
      timeoutMs: 250,
    });
    expect(['timeout', 'child_killed']).toContain(r3.reason);
    expect(snapDirs(w)).toEqual([]);
  });

  it('rejects unsafe/symlinked inputs before creating any managed root', () => {
    const w = mkWorkspace();
    fs.mkdirSync(w.trajectoryDb); // directory instead of a database file
    const r = runManagedSnapshot({ workspaceRoot: w.ws, stateDb: w.stateDb, trajectoryDb: w.trajectoryDb });
    expect(r).toMatchObject({ ok: false, reason: 'unsafe_path' });
    expect(snapDirs(w)).toEqual([]);
  });

  it('reuses snapshotPair: 3 attempts, second-db failure disposes first, skew retakes only the earlier db', () => {
    let calls = [];
    const disposed = [];
    const mk = (label, capturedAt) => ({
      ok: true,
      capturedAt,
      dispose: () => disposed.push(label),
    });
    // skew > 5s retakes the earlier db once
    let seq = 0;
    const skewStage = (dbPath) => {
      seq++;
      calls.push(dbPath);
      if (seq === 1) return mk('state-1', '2027-01-01T08:00:00.000Z');
      if (seq === 2) return mk('traj-1', '2027-01-01T08:00:10.000Z');
      return mk('state-2', '2027-01-01T08:00:09.000Z');
    };
    const pair = snapshotPair('/ws/.pd/state.db', '/ws/funnel/trajectory.db', { stage: skewStage });
    expect(pair.skewRetried).toBe(true);
    expect(pair.skewExceededMs).toBe(1000);
    expect(calls).toEqual(['/ws/.pd/state.db', '/ws/funnel/trajectory.db', '/ws/.pd/state.db']);
    expect(disposed).toEqual(['state-1']);
    pair.state.staged.dispose();
    pair.trajectory.staged.dispose();
    expect(disposed.sort()).toEqual(['state-1', 'state-2', 'traj-1']);

    // second database fails 3 times → first snapshot is disposed, error is explicit
    calls = [];
    disposed.length = 0;
    let n = 0;
    const failSecond = (dbPath) => {
      calls.push(dbPath);
      if (dbPath.endsWith('state.db')) return mk('state', '2027-01-01T08:00:00.000Z');
      n++;
      return { ok: false, reason: 'staging_error' };
    };
    expect(() => snapshotPair('/ws/.pd/state.db', '/ws/funnel/trajectory.db', { stage: failSecond })).toThrow(
      'wal_snapshot_failed',
    );
    expect(calls.filter((c) => c.endsWith('state.db'))).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith('trajectory.db'))).toHaveLength(3); // N attempts = 3
    expect(disposed).toEqual(['state']);

    // disk-full-like staging failure: retries exactly 3 times, never returns a torn snapshot
    calls = [];
    const diskFull = (dbPath) => {
      calls.push(dbPath);
      return { ok: false, reason: 'staging_error' };
    };
    expect(() => snapshotPair('/ws/.pd/state.db', '/ws/funnel/trajectory.db', { stage: diskFull })).toThrow(
      'wal_snapshot_failed',
    );
    expect(calls).toHaveLength(3);
  });

  it('managed root verification counts residue per invocation', () => {
    const w = mkWorkspace();
    const { root, tmp } = createManagedRoot(path.join(w.ws, '.tmp', 'observatory'));
    expect(verifyManagedRoot(tmp)).toEqual({ residual: 0, clean: true });
    fs.writeFileSync(path.join(tmp, 'x'), 'x');
    expect(verifyManagedRoot(tmp)).toEqual({ residual: 1, clean: false });
    fs.writeFileSync(path.join(tmp, 'y.nested'), 'x');
    expect(verifyManagedRoot(tmp)).toEqual({ residual: 2, clean: false });
    fs.rmSync(root, { recursive: true, force: true });
  });
});
