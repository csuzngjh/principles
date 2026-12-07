import {describe, expect, it} from 'vitest';
import {installPinnedRuntime} from '../../plugins/principles-disciple/scripts/verify-pinned-runtime-capability.cjs';

const pins = {codexAdapter: '1.0.0', hostRuntime: '1.0.0', core: '1.0.0', mcpServer: '1.0.0'};
const fastSeam = {windowMs: 1_000, backoffSchedule: [100, 200, 400], sleepImpl: () => {}};

function spawnFailsThenSucceeds(failuresBeforeSuccess) {
  let calls = 0;
  const impl = () => {
    calls += 1;
    if (calls <= failuresBeforeSuccess) {
      return {status: 1, stderr: 'npm error code ETARGET npm error notarget No matching version found for @principles/core@1.0.0'};
    }
    return {status: 0, stdout: 'added 4 packages'};
  };
  return {impl, calls: () => calls};
}

describe('verify-pinned-runtime install propagation window', () => {
  it('recovers inside the propagation window and surfaces the retry evidence on the success path', () => {
    const spawn = spawnFailsThenSucceeds(2);
    const result = installPinnedRuntime(pins, {...fastSeam, spawnImpl: spawn.impl});
    expect(result.runtimeDir).toBeTruthy();
    expect(result.installEvidence.attempts).toBe(3);
    expect(result.installEvidence.recoveredAfterRetries).toBe(true);
    expect(result.installEvidence.failures).toHaveLength(2);
    expect(result.installEvidence.failures[0].detail).toContain('ETARGET');
  });

  it('first-attempt success reports no recovery and performs no waiting', () => {
    const spawn = spawnFailsThenSucceeds(0);
    const result = installPinnedRuntime(pins, {...fastSeam, spawnImpl: spawn.impl});
    expect(result.installEvidence.attempts).toBe(1);
    expect(result.installEvidence.recoveredAfterRetries).toBe(false);
    expect(result.installEvidence.failures).toHaveLength(0);
  });

  it('negative control: a genuinely absent pin still fails after the bounded window with full attempt evidence', () => {
    const spawn = spawnFailsThenSucceeds(Number.POSITIVE_INFINITY);
    let thrown;
    try {
      installPinnedRuntime(pins, {...fastSeam, spawnImpl: spawn.impl});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeTruthy();
    expect(thrown.payload.ok).toBe(false);
    expect(thrown.payload.reason).toContain('probe_runtime_install_failed');
    expect(thrown.payload.reason).toContain('ETARGET');
    expect(thrown.payload.installAttempts.length).toBeGreaterThanOrEqual(3);
    expect(thrown.payload.windowMs).toBe(1_000);
    expect(thrown.payload.nextAction).toContain('propagation');
  });

  it('waits according to the backoff schedule instead of hot-looping', () => {
    const delays = [];
    const spawn = spawnFailsThenSucceeds(3);
    installPinnedRuntime(pins, {
      windowMs: 10_000,
      backoffSchedule: [100, 200, 400],
      spawnImpl: spawn.impl,
      sleepImpl: (ms) => delays.push(ms),
    });
    expect(delays).toEqual([100, 200, 400]);
  });
});
