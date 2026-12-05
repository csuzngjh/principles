/**
 * PRI-788 G4 — signal-health.json 健康产物模块测试。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SystemLogger } from '../../src/core/system-logger.js';
import { readSignalHealth, updateSignalHealth } from '../../src/core/signal-health.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

function makeStateDir(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-signal-health-'));
  const stateDir = path.join(workspace, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  tempDirs.push(workspace);
  return stateDir;
}

describe('signal-health (PRI-788 G4)', () => {
  it('updateSignalHealth creates defaults and persists mutations atomically', () => {
    const stateDir = makeStateDir();
    expect(readSignalHealth(stateDir)).toBeNull();

    updateSignalHealth(stateDir, (s) => {
      s.stage1Strong += 1;
      s.observerConsecutiveFailures = 3;
    });

    const state = readSignalHealth(stateDir);
    expect(state).not.toBeNull();
    expect(state?.stage1Strong).toBe(1);
    expect(state?.observerConsecutiveFailures).toBe(3);
    expect(state?.day).toBe(new Date().toISOString().slice(0, 10));
  });

  it('mutations accumulate across writes; timestamps are absolute', () => {
    const stateDir = makeStateDir();
    updateSignalHealth(stateDir, (s) => { s.stage2Queued += 2; });
    updateSignalHealth(stateDir, (s) => { s.stage2Queued += 1; s.lastStage2SuccessAt = '2026-09-14T00:00:00Z'; });

    const state = readSignalHealth(stateDir);
    expect(state?.stage2Queued).toBe(3);
    expect(state?.lastStage2SuccessAt).toBe('2026-09-14T00:00:00Z');
    expect(state?.updatedAt).toBeTruthy();
  });

  it('stage2DiscoverySkipped round-trips and defaults to 0 for old files', () => {
    const stateDir = makeStateDir();
    updateSignalHealth(stateDir, (s) => { s.stage2DiscoverySkipped += 2; });
    updateSignalHealth(stateDir, (s) => { s.stage2DiscoverySkipped += 1; });
    expect(readSignalHealth(stateDir)?.stage2DiscoverySkipped).toBe(3);

    // 旧格式文件（无该字段）→ 读作 0，不退化为 unknown
    const legacyDir = makeStateDir();
    const legacyPath = path.join(legacyDir, 'signal-health.json');
    const legacy = JSON.parse(fs.readFileSync(path.join(stateDir, 'signal-health.json'), 'utf-8')) as Record<string, unknown>;
    delete legacy['stage2DiscoverySkipped'];
    fs.writeFileSync(legacyPath, JSON.stringify(legacy));
    expect(readSignalHealth(legacyDir)?.stage2DiscoverySkipped).toBe(0);
  });

  it('corrupt file is rebuilt from defaults on next write (rc-1)', () => {
    const stateDir = makeStateDir();
    fs.writeFileSync(path.join(stateDir, 'signal-health.json'), '{not-json');
    expect(readSignalHealth(stateDir)).toBeNull();

    updateSignalHealth(stateDir, (s) => { s.stage2Confirmed = 7; });
    expect(readSignalHealth(stateDir)?.stage2Confirmed).toBe(7);
  });

  it('write failures never throw (旁路观测不阻塞检测管线)', () => {
    const stateDir = makeStateDir();
    // A directory at the target makes the real atomic rename fail.
    const target = path.join(stateDir, 'signal-health.json');
    fs.mkdirSync(target);
    const log = vi.spyOn(SystemLogger, 'log').mockImplementation(() => {});
    try {
      expect(() => updateSignalHealth(stateDir, (s) => { s.stage1Strong += 1; })).not.toThrow();
      expect(log).toHaveBeenCalledExactlyOnceWith(path.dirname(stateDir), 'SIGNAL_HEALTH_WRITE_FAIL', expect.any(String));
      expect(fs.readdirSync(stateDir)).toEqual(['signal-health.json']);
      expect(fs.statSync(target).isDirectory()).toBe(true);
      expect(readSignalHealth(stateDir)).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it('mock-leak stateDirs never write to the filesystem root', () => {
    // Regression: hooks tests mock WorkspaceContext with stateDir '/fake/state'.
    // On Windows path.resolve('/fake/state') is D:\fake\state, and the recursive
    // mkdir in updateSignalHealth recreated that dir after every manual deletion.
    // The guard must redirect both the read and the write to os.tmpdir().
    vi.stubEnv('NODE_ENV', 'test');
    const leaked = '/fake/state';
    const rootFile = path.join(path.resolve(leaked), 'signal-health.json');
    const mtimeBefore = fs.existsSync(rootFile) ? fs.statSync(rootFile).mtimeMs : null;

    updateSignalHealth(leaked, (s) => { s.stage1Strong += 1; });

    expect(readSignalHealth(leaked)?.stage1Strong).toBeGreaterThanOrEqual(1);
    const mtimeAfter = fs.existsSync(rootFile) ? fs.statSync(rootFile).mtimeMs : null;
    expect(mtimeAfter).toBe(mtimeBefore);
  });
});
