import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runServiceManagedOnce: vi.fn(),
}));

vi.mock('../../src/services/service-host/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/service-host/index.js')>();
  return {
    ...actual,
    runServiceManagedOnce: mocks.runServiceManagedOnce,
  };
});

import { handleServiceRunOnce } from '../../src/commands/service-run-once.js';

function mockProcessExit() {
  return vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null | undefined) => {
    throw new Error(`exit:${code}`);
  }) as (code?: string | number | null | undefined) => never);
}

function quietArgs(signal: AbortSignal, schedulerQuiet: boolean) {
  return {
    dryRun: false,
    json: false,
    trigger: 'scheduler' as const,
    schedulerQuiet,
    signal,
  };
}

describe('scheduler-quiet managed crash boundary', () => {
  beforeEach(() => {
    mocks.runServiceManagedOnce.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('quiet mode exits 1 without console output when the managed run crashes', async () => {
    mocks.runServiceManagedOnce.mockRejectedValue(new Error('injected internal crash'));
    const exitSpy = mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(handleServiceRunOnce(quietArgs(new AbortController().signal, true))).rejects.toThrow('exit:1');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('non-quiet mode preserves the original crash for interactive diagnosis', async () => {
    mocks.runServiceManagedOnce.mockRejectedValue(new Error('injected internal crash'));
    const exitSpy = mockProcessExit();

    await expect(handleServiceRunOnce(quietArgs(new AbortController().signal, false))).rejects.toThrow('injected internal crash');
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
