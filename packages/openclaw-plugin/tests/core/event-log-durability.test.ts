import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventLog } from '../../src/core/event-log.js';

const HOOK_EVENT_TYPE = 'hook_execution';
// Resolved from this file, so the test also runs from the repository root.
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Well below the vitest timeout: a child that never exits is killed and reported.
const CHILD_DEADLINE_MS = 20_000;

function eventLines(stateDir: string): Record<string, unknown>[] {
  const logsDir = path.join(stateDir, 'logs');
  return fs.readdirSync(logsDir)
    .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
    .flatMap((name) => fs.readFileSync(path.join(logsDir, name), 'utf8').split('\n'))
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function runChildToNaturalExit(bundlePath: string, stateDir: string, mode: string) {
  const startedAt = Date.now();
  const child = fork('tests/core/event-log-natural-exit-child.mjs', [], { cwd: PACKAGE_ROOT, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise<number | null>((resolve) => { child.once('exit', (code) => resolve(code)); });
  // A launch failure rejects at once and is reported as the test failure.
  const launchFailed = new Promise<never>((_resolve, reject) => { child.once('error', reject); });
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; child.kill(); }, CHILD_DEADLINE_MS);
  try {
    child.stdin?.end(JSON.stringify({ bundlePath, stateDir, mode }));
    const exitCode = await Promise.race([exited, launchFailed]);
    return { exitCode, timedOut, elapsedMs: Date.now() - startedAt, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

describe('EventLog immediate hook telemetry durability', () => {
  let tempDir: string;
  let bundlePath: string;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-log-durability-'));
    bundlePath = path.join(tempDir, 'event-log.bundle.mjs');
    // The same bundler and format as the production plugin bundle.
    await build({
      entryPoints: [path.join(PACKAGE_ROOT, 'src', 'core', 'event-log.ts')],
      outfile: bundlePath,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
      external: ['better-sqlite3'],
      logLevel: 'silent',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('a one-shot process that exits naturally leaves exactly one hook execution event on disk', async () => {
    const stateDir = path.join(tempDir, 'state');
    const result = await runChildToNaturalExit(bundlePath, stateDir, 'immediate');
    expect(result.stderr).toBe('');
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    // Well below the 30 s interval: the write cannot have come from the flush timer.
    expect(result.elapsedMs).toBeLessThan(30_000);
    const events = eventLines(stateDir);
    expect(events.filter((entry) => entry['type'] === HOOK_EVENT_TYPE)).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.['data']).toMatchObject({ hook: 'after_tool_call' });
  }, 60_000);

  it('control: other buffered events keep the existing policy and are not written at natural exit', async () => {
    const stateDir = path.join(tempDir, 'state');
    const result = await runChildToNaturalExit(bundlePath, stateDir, 'buffered-control');
    expect(result.stderr).toBe('');
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(eventLines(stateDir)).toEqual([]);
  }, 60_000);

  it('an immediate hook write keeps the events buffered before it, in order', async () => {
    const stateDir = path.join(tempDir, 'state');
    const result = await runChildToNaturalExit(bundlePath, stateDir, 'mixed');
    expect(result.stderr).toBe('');
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(eventLines(stateDir).map((entry) => entry['type'])).toEqual(['tool_call', HOOK_EVENT_TYPE]);
  }, 60_000);

  it('a failed write does not throw, reports the error and keeps the event buffered for the next write', () => {
    // A fixed clock keeps the blocked path and the write on the same daily file.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-08T12:00:00.000Z') });
    const stateDir = path.join(tempDir, 'state-failing');
    const error = vi.fn();
    const eventLog = new EventLog(stateDir, { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never);
    const blocker = path.join(stateDir, 'logs', 'events_2026-11-08.jsonl');
    // A directory at the events path makes the real append fail on every platform.
    fs.mkdirSync(blocker);
    expect(() => eventLog.recordHookExecution({ hook: 'after_tool_call' }, { flushImmediately: true })).not.toThrow();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('Failed to flush events');
    expect(eventLog.getBufferedEvents().map((entry) => entry.type)).toEqual([HOOK_EVENT_TYPE]);

    fs.rmdirSync(blocker);
    eventLog.recordHookExecution({ hook: 'llm_output' }, { flushImmediately: true });
    expect(eventLog.getBufferedEvents()).toEqual([]);
    expect(eventLines(stateDir).map((entry) => (entry['data'] as { hook: string }).hook)).toEqual(['after_tool_call', 'llm_output']);
  });
});
