import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withLockAsync } from '../src/ledger-file-lock.js';

const FAST_LOCK = { maxRetries: 2, baseRetryDelayMs: 1, maxRetryDelayMs: 2 };
const QUEUE_LOCK = { maxRetries: 100, baseRetryDelayMs: 1, maxRetryDelayMs: 10 };

describe('shared async file lock', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-async-file-lock-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('serializes writes to the same file without stopping a writer for a different file', async () => {
    const state = path.join(stateDir, 'state.txt');
    const independent = path.join(stateDir, 'other.txt');
    fs.writeFileSync(state, '0', 'utf8');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = withLockAsync(state, async () => {
      const value = Number(fs.readFileSync(state, 'utf8'));
      entered.resolve();
      await release.promise;
      fs.writeFileSync(state, String(value + 1), 'utf8');
    }, QUEUE_LOCK);
    const writers = [first];
    let secondEntered = false;
    let settled: Promise<PromiseSettledResult<void>[]> | undefined;
    let results: PromiseSettledResult<void>[];
    try {
      await Promise.race([entered.promise, first]);
      writers.push(withLockAsync(state, async () => {
        secondEntered = true;
        const value = Number(fs.readFileSync(state, 'utf8'));
        fs.writeFileSync(state, String(value + 1), 'utf8');
      }, QUEUE_LOCK));
      // Observe both outcomes now, even if the independent write fails.
      settled = Promise.allSettled(writers);
      await withLockAsync(independent, async () => {
        fs.writeFileSync(independent, 'unblocked', 'utf8');
      }, FAST_LOCK);
      expect(fs.readFileSync(independent, 'utf8')).toBe('unblocked');
      expect(secondEntered).toBe(false);
      expect(fs.readFileSync(state, 'utf8')).toBe('0');
    } finally {
      release.resolve();
      results = await (settled ?? Promise.allSettled(writers));
    }
    expect(results).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ]);
    expect(fs.readFileSync(state, 'utf8')).toBe('2');
  });

  it('propagates an async writer error and lets the next writer acquire the same file', async () => {
    const state = path.join(stateDir, 'state.txt');
    const failure = new Error('writer failed');
    await expect(withLockAsync(state, async () => {
      await Promise.resolve();
      throw failure;
    }, FAST_LOCK)).rejects.toBe(failure);

    await expect(withLockAsync(state, async () => {
      fs.writeFileSync(state, 'recovered', 'utf8');
      return 'saved';
    }, FAST_LOCK)).resolves.toBe('saved');
    expect(fs.readFileSync(state, 'utf8')).toBe('recovered');
  });

  it('lets an async writer reclaim a lock left by an exited process', async () => {
    const state = path.join(stateDir, 'state.txt');
    const lockPath = state + '.lock';
    // Have a real child leave a freshly owned marker and exit. Recovery
    // must be based on liveness, not on an artificially aged file.
    const child = spawnSync(process.execPath, [
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], String(process.pid), { flag: 'wx' })",
      lockPath,
    ], { encoding: 'utf8', timeout: 5_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(child.pid));

    await withLockAsync(state, async () => {
      fs.writeFileSync(state, 'recovered', 'utf8');
    }, FAST_LOCK);
    expect(fs.readFileSync(state, 'utf8')).toBe('recovered');
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});
