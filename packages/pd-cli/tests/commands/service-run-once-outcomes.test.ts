import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPdProgram } from '../../src/program.js';
import {
  resolveCoordinatorInstallIdentity,
  runServiceManagedOnce,
  runServiceRunOnce,
  type RunOnceResult,
} from '../../src/services/service-host/index.js';

vi.mock('../../src/services/service-host/index.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/service-host/index.js')>(),
  runServiceManagedOnce: vi.fn(),
  runServiceRunOnce: vi.fn(),
}));

const home = resolve('synthetic-home');
const install = resolveCoordinatorInstallIdentity({}, { trustedHomeDir: home });
if (!install.ok) throw new Error(install.reason);
const refusal = {
  ok: false,
  outcome: 'refused',
  runId: 'run-1',
  reason: 'service_run_lock_release_failed:busy',
  nextAction: 'Inspect the lock.',
} as const;
const results = [
  { ...refusal, reason: 'install_identity_refused:home_not_absolute', nextAction: 'Fix the home.' },
  { ...refusal, statusWrite: { ok: true, path: 'status.json' } },
  { ...refusal, statusWrite: { ok: false, reason: 'read-only', nextAction: 'Check permissions.' } },
  {
    ok: true, outcome: 'already_running', runId: 'run-2', identity: install.identity,
    holderBodyHash: 'holder-hash', reason: 'service_run_lock_held', nextAction: 'Wait.',
  },
] satisfies RunOnceResult[];

const originalExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  process.exitCode = originalExitCode;
});

describe.each([false, true])('service run-once dryRun=%s', (dryRun) => {
  describe.each([false, true])('json=%s', (json) => {
    describe.each([false, true])('schedulerQuiet=%s', (schedulerQuiet) => {
      it.each(results)('returns after $outcome (case %#)', async (result) => {
        const command = buildPdProgram().commands.find(c => c.name() === 'service')
          ?.commands.find(c => c.name() === 'run-once');
        if (!command) throw new Error('service run-once not registered');
        // Commander retains flags across parses of the singleton program.
        for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue);
        const signals = () => ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => process.listenerCount(s));
        const before = signals();
        const events: unknown[] = [];
        const record = (channel: string, ...values: unknown[]) => {
          events.push([channel, process.exitCode, signals(), ...values]);
        };
        vi.spyOn(console, 'log').mockImplementation((...args) => record('stdout', ...args));
        vi.spyOn(console, 'error').mockImplementation((...args) => record('stderr', ...args));
        // Let exit return: even then neither coordinator result may fall through to completed.
        const exitPort: { exit(code?: number): void } = process;
        vi.spyOn(exitPort, 'exit').mockImplementation(code => record('exit', code));
        process.exitCode = 73;
        vi.mocked(runServiceManagedOnce).mockResolvedValue(result);
        vi.mocked(runServiceRunOnce).mockReturnValue(result);

        await command.parseAsync([
          '--pd-home', home, ...(dryRun ? ['--dry-run'] : []),
          ...(json ? ['--json'] : []), ...(schedulerQuiet ? ['--scheduler-quiet'] : []),
        ], { from: 'user' });

        expect(runServiceManagedOnce).toHaveBeenCalledTimes(dryRun ? 0 : 1);
        expect(runServiceRunOnce).toHaveBeenCalledTimes(dryRun ? 1 : 0);
        expect(signals()).toEqual(before);
        const { outcome, runId, reason, nextAction } = result;
        const code = outcome === 'refused' ? 1 : 0;
        expect(process.exitCode).toBe(code);
        const statusWrite = 'statusWrite' in result ? result.statusWrite : undefined;
        const document = { schemaVersion: 'pd.service-run-status.v1', outcome, dryRun, runId, reason, nextAction, statusWrite };
        const human = outcome === 'refused'
          ? [`pd service run-once refused: ${reason}`, `Next action: ${nextAction}`,
              ...(statusWrite?.ok === false ? ['  status write FAILED: read-only'] : [])]
          : [`pd service run-once${dryRun ? '' : ' (managed)'}: already running (lock held).`,
              '  holder: holder-hash', '  next:   Wait.'];
        const stream = !json && outcome === 'refused' ? 'stderr' : 'stdout';
        const lines = json ? [JSON.stringify(document)] : human;
        expect(events).toEqual(schedulerQuiet
          ? [['exit', code, before, code]]
          : lines.map(line => [stream, 73, before, line]));
      });
    });
  });
});
