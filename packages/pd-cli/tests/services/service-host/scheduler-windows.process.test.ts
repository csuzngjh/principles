/**
 * REAL Windows Task Scheduler acceptance (task §9.F / §10): the only mock is
 * the pdHome (an isolated temp install identity so the task name cannot
 * collide with any real PD install). Everything else is the REAL OS:
 * powershell.exe, the ScheduledTasks module and the task store.
 *
 * TWO real regimes, auto-detected once:
 *  - STANDARD hosts (incl. CI runners): the UNELEVATED production path works
 *    end-to-end — the whole lifecycle uses the real spawn runner.
 *  - HARDENED hosts (this dev box: machine policy denies unelevated task
 *    registration — verified live): that denial is first asserted as the
 *    honesty contract (task §5: permission denial must NEVER read as "not
 *    installed"), then the SAME adapter scripts run through an elevated
 *    PowerShell bridge (silent-elevation host) for the rest of the
 *    lifecycle. On standard machines the bridge is never used.
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { schedulerInvocationArgs, schedulerIdentityFor, type SchedulerAdapter, type SchedulerCommandResult, type SchedulerCommandRunner, type SchedulerRegistration } from '../../../src/services/service-host/scheduler/contract.js';
import { createWindowsSchedulerAdapter } from '../../../src/services/service-host/scheduler/windows.js';
import { createSpawnSchedulerRunner, nodeSchedulerFileIo } from '../../../src/services/service-host/scheduler/runtime-io.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'pd-scheduler-win-real-'));
const pdHome = path.join(home, '.pd');
// A harmless isolated Node script stands in for the CLI, proving argument,
// working-directory, console visibility and nonzero exit-code transport.
const registration: SchedulerRegistration = {
  pdHome,
  homeDir: path.dirname(pdHome),
  cliEntry: path.join(pdHome, 'runtime', '%WINDIR% & 中文', 'index.js'),
  nodePath: process.execPath,
  intervalMs: 60_000,
  identity: schedulerIdentityFor(pdHome),
};
const fixtureReceipt = path.join(pdHome, 'fixture-receipt.json');
const stopProbeFlag = path.join(pdHome, 'stop-probe.flag');
const stopProbePid = path.join(pdHome, 'stop-probe.pid');

function prepareFixture(): void {
  mkdirSync(path.dirname(registration.cliEntry), { recursive: true });
  // Sample the Node process console from a hidden child on the real Windows
  // CI runner. CREATE_NO_WINDOW promises no console window, not necessarily
  // no attachable console session; an invisible console is not a popup.
  // https://learn.microsoft.com/windows/win32/procthread/process-creation-flags
  // Capture GetLastWin32Error in the native call boundary; do not turn a probe
  // failure into invisible. This cannot observe a user's Windows Terminal UI.
  const consoleProbe = [
    "Add-Type -TypeDefinition @'",
    'using System; using System.Runtime.InteropServices;',
    'public static class PdConsoleProbe {',
    ' [DllImport("kernel32.dll")] public static extern bool FreeConsole();',
    ' [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);',
    ' [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();',
    ' [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);',
    ' public static string Probe(uint pid) {',
    '   bool attached = false;',
    '   for (int sample = 0; sample < 10; sample++) {',
    '     if (!attached) {',
    '       FreeConsole();',
    '       attached = AttachConsole(pid);',
    '       if (!attached) {',
    '         int error = Marshal.GetLastWin32Error();',
    '         if (error != 6) return "error:" + error;',
    '       }',
    '     }',
    '     if (attached && IsWindowVisible(GetConsoleWindow())) return "visible";',
    '     System.Threading.Thread.Sleep(50);',
    '   }',
    '   return attached ? "hidden" : "none";',
    ' }',
    '}',
    "'@",
    '[PdConsoleProbe]::Probe(PD_FIXTURE_PID)',
  ].join('\r\n');
  writeFileSync(registration.cliEntry, [
    'const fs = require("node:fs");',
    'const child = require("node:child_process");',
    `if (fs.existsSync(${JSON.stringify(stopProbeFlag)})) {`,
    `  fs.writeFileSync(${JSON.stringify(stopProbePid)}, String(process.pid));`,
    '  setTimeout(() => process.exit(0), 60000);',
    '} else {',
    `const ps = ${JSON.stringify(consoleProbe)}.replace("PD_FIXTURE_PID", String(process.pid));`,
    'const visibility = child.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 15000 }).trim();',
    `fs.writeFileSync(${JSON.stringify(fixtureReceipt)}, JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), visibility }));`,
    'setTimeout(() => process.exit(23), 500);',
    '}',
  ].join('\n'), 'utf8');
}

/** Render a failed adapter result for assertion messages (real-OS diagnostics). */
function explain(result: { ok: boolean; kind?: string; reason?: string; nextAction?: string }): string {
  return result.ok ? '' : `${result.kind ?? 'unknown'}: ${result.reason ?? ''} — ${result.nextAction ?? ''}`;
}

const unelevatedAdapter = createWindowsSchedulerAdapter({
  runner: createSpawnSchedulerRunner({ timeoutMs: 90_000 }),
  fileIo: nodeSchedulerFileIo,
});

/** Set by the regime probe (first test): which adapter the lifecycle uses. */
let lifecycleAdapter: SchedulerAdapter = unelevatedAdapter;
/**
 * Set when the hardened-host regime cannot reach an elevated context (UAC
 * consent unavailable in a headless/disconnected session — observed live):
 * the remaining lifecycle tests SKIP with this reason instead of failing.
 * On standard hosts (CI) the unelevated path never sets this.
 */
let elevationUnavailableReason: string | null = null;

/**
 * Elevated PowerShell bridge (HARDENED hosts only): runs the EXACT script
 * the adapter produced inside an elevated process and returns its stdout.
 * Output crosses the boundary via a temp file because an elevated child
 * cannot inherit our stdio pipes.
 */
function createElevatedRunner(scratchDir: string): SchedulerCommandRunner {
  return {
    async run(command, args, extraEnv): Promise<SchedulerCommandResult> {
      const script = args[args.length - 1] ?? '';
      const id = randomUUID().slice(0, 8);
      const scriptFile = path.join(scratchDir, `op-${id}.ps1`);
      const outFile = path.join(scratchDir, `op-${id}.out`);
      // The wrapper re-exports the adapter's extraEnv (PD_TASK_XML) because
      // the elevated process does not inherit our environment; the & { … }
      // wrap keeps the pipe bound to the whole multi-statement script.
      const envLines = extraEnv === undefined
        ? ''
        : Object.entries(extraEnv).map(([k, v]) => `$env:${k} = '${v.replace(/'/g, "''")}'`).join('; ') + '; ';
      writeFileSync(scriptFile, `& { ${envLines}${script} } | Out-File -FilePath '${outFile}' -Encoding utf8`, 'utf8');
      const code = await new Promise<number | null>((resolve) => {
        const child = spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `$p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File','${scriptFile.replace(/'/g, "''")}'); exit $p.ExitCode`,
        ], { stdio: 'ignore', windowsHide: true });
        child.on('close', (c) => resolve(c));
        child.on('error', () => resolve(null));
      });
      let stdout = '';
      try {
        stdout = readFileSync(outFile, 'utf8');
      } catch {
        stdout = '';
      }
      return { code, stdout, stderr: '' };
    },
  };
}

const elevatedAdapter = createWindowsSchedulerAdapter({
  runner: createElevatedRunner(home),
  fileIo: nodeSchedulerFileIo,
});

afterAll(async () => {
  // Unconditional cleanup with BOTH adapters: the temp identity's task must
  // not survive the suite even when an assertion failed earlier. Each
  // uninstall is AWAITED — a discarded Promise lets the test process exit
  // mid-cleanup and leak the scheduled task.
  try {
    await elevatedAdapter.uninstall(registration);
  } catch {
    // Best-effort: the unelevated pass below still runs.
  }
  try {
    await unelevatedAdapter.uninstall(registration);
  } catch {
    // Best-effort cleanup — the temp dir removal still runs.
  }
  rmSync(home, { recursive: true, force: true });
}, 120_000);

describe.runIf(process.platform === 'win32')('real Windows Task Scheduler lifecycle (isolated identity)', () => {
  it(
    'regime probe: unelevated install either works (standard host → unelevated lifecycle) or is denied WITHOUT reading as "not installed" (hardened host → elevated bridge)',
    { timeout: 240_000 },
    async (ctx) => {
      if (elevationUnavailableReason !== null) {
        ctx.skip({ reason: elevationUnavailableReason });
        return;
      }
      prepareFixture();
      const result = await unelevatedAdapter.install(registration);
      if (result.ok) {
        // Standard host: the unelevated production path registered the task.
        lifecycleAdapter = unelevatedAdapter;
        expect(result.facts.registered).toBe(true);
        expect(result.facts.enabled).toBe(false);
        return;
      }
      // A hosted Windows runner must execute the real lifecycle, not turn a
      // compiler/probe regression into a false green via the local UAC escape.
      if (process.env.GITHUB_ACTIONS === 'true') throw new Error(explain(result));
      // Hardened host: the denial must be a structured command failure
      // carrying the failure identity — registered is never "false, all good".
      expect(result.kind).toBe('command_failed');
      expect(result.reason).toContain('scheduler_mutation_failed');
      expect(result.nextAction).not.toContain('not installed');
      // Elevation capability probe: a canceled UAC consent (headless or
      // disconnected console session) means the elevated bridge cannot run
      // — the remaining lifecycle tests skip honestly instead of failing.
      const marker = path.join(home, 'elev-capability.txt');
      const probe = await new Promise<boolean>((resolve) => {
        const child = spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `$p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList @('-NoProfile','-Command','Set-Content -Path '${marker}' -Value ok'); exit $p.ExitCode`,
        ], { stdio: 'ignore', windowsHide: true });
        child.on('close', (code) => resolve(code === 0));
        child.on('error', () => resolve(false));
      });
      if (!probe) {
        elevationUnavailableReason = 'elevated context unavailable (UAC consent canceled/timed out in this session) — the real lifecycle needs console consent on this hardened host; standard hosts run the unelevated path';
        return;
      }
      lifecycleAdapter = elevatedAdapter;
    },
  );

  it(
    'install → registered + DISABLED (installed_disabled)',
    { timeout: 240_000 },
    async (ctx) => {
      if (elevationUnavailableReason !== null) {
        ctx.skip({ reason: elevationUnavailableReason });
        return;
      }
      const result = await lifecycleAdapter.install(registration);
      expect(result.ok, explain(result)).toBe(true);
      if (!result.ok) return;
      // Standard host: the probe already registered — this re-install is the
      // refresh rewrite (changed=true, definition re-registered preserving
      // OS state). Hardened host: the elevated bridge does the real first
      // registration here.
      expect(result.changed).toBe(lifecycleAdapter === elevatedAdapter);
      expect(result.facts.registered).toBe(true);
      expect(result.facts.enabled).toBe(false);
      expect(result.facts.platform).toBe('win32');
    },
  );

  it(
    're-install is idempotent and PRESERVES the disabled state',
    { timeout: 240_000 },
    async (ctx) => {
      if (elevationUnavailableReason !== null) {
        ctx.skip({ reason: elevationUnavailableReason });
        return;
      }
      const result = await lifecycleAdapter.install(registration);
      expect(result.ok, explain(result)).toBe(true);
      if (!result.ok) return;
      // An exact current launcher registration is a true no-op, keeping the
      // disabled state and avoiding repeated compilation.
      expect(result.changed).toBe(false);
      expect(result.facts.enabled).toBe(false);
    },
  );

  it(
    'enable → enabled; status reads it back from the OS',
    { timeout: 240_000 },
    async (ctx) => {
      if (elevationUnavailableReason !== null) {
        ctx.skip({ reason: elevationUnavailableReason });
        return;
      }
      const enabled = await lifecycleAdapter.enable(registration);
      expect(enabled.ok, explain(enabled)).toBe(true);
      if (!enabled.ok) return;
      expect(enabled.facts.enabled).toBe(true);

      const status = await lifecycleAdapter.status(registration);
      expect(status.ok, explain(status)).toBe(true);
      if (!status.ok) return;
      expect(status.facts.registered).toBe(true);
      expect(status.facts.enabled).toBe(true);
      expect(status.facts.triggerIntervalMs).toBe(60_000);
    },
  );

  it(
    'the OS REALLY starts the registered command (Start-ScheduledTask → non-null LastRunTime/LastTaskResult)',
    { timeout: 300_000 },
    async (ctx) => {
      if (elevationUnavailableReason !== null) {
        ctx.skip({ reason: elevationUnavailableReason });
        return;
      }
      // Drive the exact OS registration. Nothing calls an actual PD runtime.
      await new Promise<void>((resolve, reject) => {
        const child = spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `Start-ScheduledTask -TaskName '${registration.identity.windowsTaskName}'`,
        ], { stdio: 'ignore', windowsHide: true });
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Start-ScheduledTask exited ${code ?? 'null'}`))));
        child.on('error', (error) => reject(error));
      });
      let status = await lifecycleAdapter.status(registration);
      for (let attempt = 0; attempt < 30; attempt++) {
        if (status.ok && status.facts.lastResult === '23' && status.facts.active !== true) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
        status = await lifecycleAdapter.status(registration);
      }
      expect(status.ok, explain(status)).toBe(true);
      if (!status.ok) return;
      expect(status.facts.lastRunAt).not.toBeNull();
      expect(status.facts.lastResult).toBe('23');
      const receipt = JSON.parse(readFileSync(fixtureReceipt, 'utf8'));
      expect(receipt).toEqual({
        argv: schedulerInvocationArgs(registration, { schedulerQuiet: true }),
        cwd: registration.pdHome,
        visibility: expect.stringMatching(/^(?:none|hidden)$/),
      });
    },
  );

  it('stopping the exact isolated scheduled task also stops the waiting Node child', { timeout: 180_000 }, async (ctx) => {
    if (elevationUnavailableReason !== null) {
      ctx.skip({ reason: elevationUnavailableReason });
      return;
    }
    writeFileSync(stopProbeFlag, '');
    const run = async (command: string) => {
      const result = await createSpawnSchedulerRunner().run('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command]);
      expect(result.code, result.stderr).toBe(0);
    };
    const name = registration.identity.windowsTaskName;
    let pid: number | undefined;
    const alive = (p: number) => {
      try { process.kill(p, 0); return true; } catch { return false; }
    };
    try {
      await run(`Start-ScheduledTask -TaskName '${name}'`);
      for (let attempt = 0; attempt < 30 && !existsSync(stopProbePid); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      pid = Number(readFileSync(stopProbePid, 'utf8'));
      expect(Number.isSafeInteger(pid) && pid > 0 && alive(pid)).toBe(true);
      // Disable future triggers; the current action and Node deliberately
      // remain running until the real Task Scheduler stop operation below.
      const disabled = await lifecycleAdapter.disable(registration);
      expect(disabled.ok, explain(disabled)).toBe(true);
      expect(alive(pid)).toBe(true);
      await run(`Stop-ScheduledTask -TaskName '${name}'`);
      for (let attempt = 0; attempt < 10 && alive(pid); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      expect(alive(pid), 'the scheduled child must not outlive the stopped wrapper').toBe(false);
    } finally {
      // The only PID from this private fixture is its own harmless sleeper.
      // A failing stop contract must not leak the test process.
      if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0 && alive(pid)) {
        try { process.kill(pid); } catch { /* exited concurrently */ }
      }
    }
  });

  it(
    'disable → disabled; uninstall → registration gone; re-uninstall is a no-op',
    { timeout: 240_000 },
    async (ctx) => {
      if (elevationUnavailableReason !== null) {
        ctx.skip({ reason: elevationUnavailableReason });
        return;
      }
      const disabled = await lifecycleAdapter.disable(registration);
      expect(disabled.ok, explain(disabled)).toBe(true);
      if (!disabled.ok) return;
      expect(disabled.facts.enabled).toBe(false);

      const removed = await lifecycleAdapter.uninstall(registration);
      expect(removed.ok, explain(removed)).toBe(true);
      if (!removed.ok) return;
      expect(removed.changed).toBe(true);

      const status = await lifecycleAdapter.status(registration);
      expect(status.ok, explain(status)).toBe(true);
      if (!status.ok) return;
      expect(status.facts.registered).toBe(false);

      const again = await lifecycleAdapter.uninstall(registration);
      expect(again.ok, explain(again)).toBe(true);
      if (!again.ok) return;
      expect(again.changed).toBe(false);
    },
  );
});

