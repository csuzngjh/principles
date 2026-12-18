import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePdHome } from '@principles/install-layout';
import { resolveWorkspaceDir } from '../../src/resolve-workspace.js';
import { handleCodexWorker } from '../../src/commands/codex-worker.js';
import { handleWorkbuddyWorker } from '../../src/commands/workbuddy-worker.js';
import { handleOpenClawWorker } from '../../src/commands/openclaw-worker.js';

vi.mock('../../src/resolve-workspace.js', () => ({ resolveWorkspaceDir: vi.fn() }));
vi.mock('@principles/install-layout', async (original) => ({
  ...await original<typeof import('@principles/install-layout')>(),
  resolvePdHome: vi.fn(),
}));

const timestamp = '2026-01-02T03:04:05.000Z';
const previousExitCode = process.exitCode;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(timestamp));
  process.exitCode = undefined;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = previousExitCode;
});

function expectFailure(host: string, reason: string, nextAction: string, stderrPrefix?: string): void {
  const expected = { generatedAt: timestamp, host, error: 'cli_contract', reason, nextAction };
  expect(vi.mocked(console.log).mock.calls).toEqual(stderrPrefix ? [] : [[JSON.stringify(expected)]]);
  expect(vi.mocked(console.error).mock.calls).toEqual(stderrPrefix ? [[`${stderrPrefix}: ${nextAction}`]] : []);
  expect(process.exitCode).toBe(1);
  expect(resolveWorkspaceDir).not.toHaveBeenCalled();
  expect(resolvePdHome).not.toHaveBeenCalled();
}

describe('worker errors stop before workspace resolution, admission or execution', () => {
  for (const json of [false, true]) {
    for (const [host, name, tag, run] of [
      ['codex', 'Codex', 'CodexWorker', handleCodexWorker],
      ['workbuddy', 'WorkBuddy', 'WorkbuddyWorker', handleWorkbuddyWorker],
    ] as const) {
      it(`${host} requires a mode (json=${json})`, async () => {
        await run({ json });
        expectFailure(host, 'mode_required',
          `The ${name} worker is bounded by design: pass --once for one cycle or --status for the no-op scan. There is no continuous mode — the PD Service Host owns triggering.`,
          json ? undefined : `[PD:${tag}] mode_required`);
      });

      it(`${host} rejects conflicting modes (json=${json})`, async () => {
        await run({ json, once: true, status: true });
        expectFailure(host, 'once_and_status_mutually_exclusive',
          'Choose --once (one bounded consuming cycle) or --status (no-op scan), not both.',
          json ? undefined : `[PD:${tag}] once_and_status_mutually_exclusive`);
      });
    }

    it(`OpenClaw prioritizes missing mode over missing path (json=${json})`, async () => {
      await handleOpenClawWorker({ json });
      if (json) {
        expectFailure('openclaw', 'json_without_once_or_readiness',
          'Use --json with --once (one bounded cycle) or --readiness (no-consume self-check).');
      } else {
        expectFailure('openclaw', 'mode_required',
          'The OpenClaw worker is bounded by design: pass --once for one cycle or --readiness for the no-consume self-check. There is no continuous mode — the PD Service Host owns triggering.');
      }
    });

    it(`OpenClaw always prints conflicting modes as JSON (json=${json})`, async () => {
      await handleOpenClawWorker({ json, once: true, readiness: true, workspace: ' ' });
      expectFailure('openclaw', 'once_and_readiness_mutually_exclusive',
        'Choose --once (bounded consuming cycle) or --readiness (no-consume self-check), not both.');
    });

    for (const mode of [{ once: true }, { readiness: true, workspace: ' ' }]) {
      it(`OpenClaw rejects a missing or blank workspace for ${Object.keys(mode)[0]} (json=${json})`, async () => {
        await handleOpenClawWorker({ json, ...mode });
        expectFailure('openclaw', 'workspace_required',
          'Pass --workspace <canonical-workspace-dir>; the OpenClaw worker never infers a workspace from the working directory.',
          json ? undefined : '[PD:OpenClawWorker] --workspace is required');
      });
    }
  }
});
