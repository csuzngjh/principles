/**
 * Windows scheduler adapter — current-user Task Scheduler task via the
 * ScheduledTasks PowerShell module (SPEC-PD-SERVICE-HOST-001 §10.1, task §3.2).
 *
 * Protocol: every operation is ONE `powershell.exe -Command` script that
 *   - forces UTF-8 console output (ConvertTo-Json must not mojibake);
 *   - reports either a structured JSON body or `{ok:false, errorId, message}`
 *     from a single catch — the FullyQualifiedErrorId is a stable English
 *     identifier, so permission denial (AccessDenied) is NEVER confused with
 *     "task not found" (ScheduledTaskNotFound); localized stderr prose is
 *     never parsed;
 *   - receives file paths through environment variables — nothing is
 *     interpolated into the script except task names, which this package
 *     generates from [A-Za-z0-9-] only.
 *
 * Security shape (task §3.2): LogonTrigger + repeating TimeTrigger,
 * InteractiveToken principal ("run only when user is logged on"), RunLevel
 * LeastPrivilege (no elevation), absolute node/entry paths, no credentials,
 * MultipleInstancesPolicy=IgnoreNew (OS-level overlap convergence that
 * complements the install-level run lock).
 */
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { schedulerInvocationArgs } from './contract.js';
import type {
  SchedulerAdapter,
  SchedulerCommandRunner,
  SchedulerCommandResult,
  SchedulerFacts,
  SchedulerFileIo,
  SchedulerIdentity,
  SchedulerOperationResult,
  SchedulerRegistration,
} from './contract.js';

const POWERSHELL_ARGS_PREFIX = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const;

/** ISO-8601 duration for the Task XML repetition interval. */
export function windowsRepetitionDuration(intervalMs: number): string {
  if (intervalMs % 60_000 === 0) return `PT${Math.round(intervalMs / 60_000)}M`;
  return `PT${Math.round(intervalMs / 1000)}S`;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&apos;';
    }
  });
}

/** Max one run-once coordinator may legitimately take (own bounds are tighter). */
const EXECUTION_TIME_LIMIT = 'PT8H';

/**
 * Serialize ONE argument the way CommandLineToArgvW parses it back
 * (task §3.2 review): an argument containing whitespace, a quote, or the
 * empty string is wrapped in double quotes; a run of `n` backslashes
 * immediately before a quote or the closing quote is doubled, and an
 * embedded `"` is emitted as `\"`. Exported for the round-trip tests —
 * quoting only the CLI path while joining the rest raw let a spaced
 * `--pd-home` root split into extra argv entries on the OS side.
 */
export function windowsSerializeArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

/** Serialize a full argv to the single command-line string the task's Exec uses. */
export function windowsSerializeCommandLine(argv: readonly string[]): string {
  return argv.map(windowsSerializeArg).join(' ');
}

/**
 * CommandLineToArgvW-faithful command-line parser (the same algorithm the
 * Windows process startup applies): `2n` backslashes + quote = `n` literal
 * backslashes + delimiter; `2n+1` + quote = `n` backslashes + a literal
 * quote; unquoted whitespace splits. Ownership verification and the
 * serialization tests both go through this — never a string-contains
 * shortcut (task §3.2/§5).
 */
export function windowsParseCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let current = '';
  let tokenStarted = false;
  let inQuotes = false;
  let i = 0;
  while (i < commandLine.length) {
    const ch = commandLine[i];
    if (ch === ' ' || ch === '\t') {
      if (inQuotes) {
        current += ch;
      } else if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      i += 1;
      continue;
    }
    if (ch === '\\') {
      let backslashes = 0;
      while (commandLine[i] === '\\') {
        backslashes += 1;
        i += 1;
      }
      if (commandLine[i] === '"') {
        if (backslashes % 2 === 0) {
          current += '\\'.repeat(backslashes / 2);
          inQuotes = !inQuotes;
          tokenStarted = true;
        } else {
          current += '\\'.repeat((backslashes - 1) / 2) + '"';
          tokenStarted = true;
        }
        i += 1;
      } else {
        current += '\\'.repeat(backslashes);
        tokenStarted = true;
      }
      continue;
    }
    if (ch === '"') {
      // A `""` inside a quoted run is an escaped quote for MSVC argv rules;
      // outside it toggles quoting. Two adjacent quotes mid-token collapse.
      if (inQuotes && commandLine[i + 1] === '"') {
        current += '"';
        i += 2;
        continue;
      }
      inQuotes = !inQuotes;
      tokenStarted = true;
      i += 1;
      continue;
    }
    current += ch;
    tokenStarted = true;
    i += 1;
  }
  if (tokenStarted) args.push(current);
  return args;
}

/**
 * Task Scheduler StartBoundary with an EXPLICIT timezone (task §8 review):
 * `YYYY-MM-DDTHH:MM:SS±HH:MM`. UTC input keeps a real offset marker —
 * stripping `Z` used to pass a UTC instant off as local time and shifted
 * the first trigger by the host's UTC offset.
 */
export function formatWindowsStartBoundary(epochMs: number, offsetMinutesEast: number): string {
  const local = new Date(epochMs + offsetMinutesEast * 60_000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const sign = offsetMinutesEast >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutesEast);
  return (
    `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

// Windows 10+ provides atomic job assignment at process creation. A GUI
// launcher requests CREATE_NO_WINDOW and owns the sole handle to a kill-on-
// close job; even a hard Task Scheduler stop terminates the whole child tree.
// A WScript.Run(hidden, wait) prototype passed argv/window/exit tests but
// left the live Node child behind when Task Scheduler stopped the parent.
const WINDOWS_SCHEDULER_LAUNCHER = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class PdServiceLauncher {
    const uint CreateNoWindow = 0x08000000;
    const uint ExtendedStartupInfoPresent = 0x00080000;
    const uint KillOnJobClose = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;
    static readonly IntPtr JobListAttribute = new IntPtr(0x0002000D);

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, xSize, ySize, xChars, yChars, fill, flags;
        public ushort showWindow, reserved2Size;
        public IntPtr reserved2, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfoEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static int Main(string[] args) {
        if (args.Length != 1) return 1;
        IntPtr job = IntPtr.Zero, list = IntPtr.Zero, jobPtr = IntPtr.Zero;
        bool initialized = false;
        ProcessInfo process = new ProcessInfo();
        try {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return 1;
            var limits = new ExtendedLimits();
            limits.Basic.LimitFlags = KillOnJobClose;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(ExtendedLimits)))) return 1;
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            if (size == IntPtr.Zero) return 1;
            list = Marshal.AllocHGlobal(size);
            if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) return 1;
            initialized = true;
            jobPtr = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobPtr, job);
            if (!UpdateProcThreadAttribute(list, 0, JobListAttribute, jobPtr, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) return 1;
            if (args[0] == "--probe") return 0;
            if (args[0].Length == 0 || args[0].Length % 4 != 0) return 1;
            var command = new StringBuilder(args[0].Length / 4);
            for (int i = 0; i < args[0].Length; i += 4) {
                int lo = Convert.ToInt32(args[0].Substring(i, 2), 16);
                int hi = Convert.ToInt32(args[0].Substring(i + 2, 2), 16);
                command.Append((char)(lo | hi << 8));
            }
            var startup = new StartupInfoEx();
            startup.Startup.cb = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Attributes = list;
            // No shell interpolation, no inherited Job handle and no detached process.
            // Inherit the Scheduled Task's current directory and environment.
            if (!CreateProcessW(null, command, IntPtr.Zero, IntPtr.Zero, false,
                CreateNoWindow | ExtendedStartupInfoPresent, IntPtr.Zero, null, ref startup, out process)) return 1;
            if (WaitForSingleObject(process.Process, 0xffffffff) != 0) return 1;
            uint exitCode;
            return GetExitCodeProcess(process.Process, out exitCode) ? unchecked((int)exitCode) : 1;
        } catch { return 1; }
        finally {
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
            if (initialized) DeleteProcThreadAttributeList(list);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            if (jobPtr != IntPtr.Zero) Marshal.FreeHGlobal(jobPtr);
            if (job != IntPtr.Zero) CloseHandle(job);
        }
    }
}
`;

const LAUNCHER_DIRECTORY = 'scheduler-launch-win-v1-' + createHash('sha256').update(WINDOWS_SCHEDULER_LAUNCHER).digest('hex').slice(0, 16);
const LAUNCHER_NAME = 'pd-service-launch.exe';

function launcherPath(registration: SchedulerRegistration): string {
  return path.win32.join(registration.pdHome, 'service', LAUNCHER_DIRECTORY + '-' + randomUUID(), LAUNCHER_NAME);
}

/** Only our managed directory shape (source version + unique attempt) can own the native action. */
// When updating the source in a future release, retain the exact predecessor
// directory prefix here for safe upgrade/uninstall; never accept arbitrary
// launchers. No predecessor exists for the first shipped native launcher.
const KNOWN_LAUNCHER_DIRECTORIES = [LAUNCHER_DIRECTORY];

function managedLauncherVersion(registration: SchedulerRegistration, command: string): string | undefined {
  const directory = path.win32.dirname(command);
  const relative = path.win32.relative(path.win32.join(registration.pdHome, 'service'), directory);
  if (path.win32.basename(command).toLowerCase() !== LAUNCHER_NAME) return undefined;
  return KNOWN_LAUNCHER_DIRECTORIES.find(prefix => relative.toLowerCase().startsWith(prefix + '-')
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(relative.slice(prefix.length + 1)));
}

function nodeInvocation(registration: SchedulerRegistration): readonly string[] {
  return [registration.nodePath, ...schedulerInvocationArgs(registration, { schedulerQuiet: true })];
}

function schedulerArgumentsString(registration: SchedulerRegistration): string {
  const payload = Buffer.from(windowsSerializeCommandLine(nodeInvocation(registration)), 'utf16le').toString('hex');
  return payload;
}

export function buildWindowsTaskXml(registration: SchedulerRegistration, now: Date = new Date(), enabled = false): string {
  const { pdHome, intervalMs } = registration;
  const launcher = launcherPath(registration);
  const startBoundary = formatWindowsStartBoundary(now.getTime(), -now.getTimezoneOffset());
  const args = schedulerArgumentsString(registration);
  return [
    // No encoding declaration: Task Scheduler's MSXML rejects a UTF-8
    // declaration on a string-sourced document with "cannot switch
    // encoding" (HRESULT 0x8004131a, verified on a real zh-CN host).
    '<?xml version="1.0"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>PD Service Host managed run-once trigger for pdHome ${escapeXml(pdHome)}. Installed by pd service install; remove with pd service uninstall.</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    '      <UserId>__PD_TASK_USER__</UserId>',
    '    </LogonTrigger>',
    '    <TimeTrigger>',
    `      <StartBoundary>${startBoundary}</StartBoundary>`,
    '      <Enabled>true</Enabled>',
    '      <Repetition>',
    `        <Interval>${windowsRepetitionDuration(intervalMs)}</Interval>`,
    '        <StopAtDurationEnd>false</StopAtDurationEnd>',
    '      </Repetition>',
    '    </TimeTrigger>',
    '  </Triggers>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    // installed_disabled: a FRESH registration never fires until
    // `pd service enable` flips it (task §5). On refresh the caller passes
    // the preserved OS enabled state (task §15).
    `    <Enabled>${enabled ? 'true' : 'false'}</Enabled>`,
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    `    <ExecutionTimeLimit>${EXECUTION_TIME_LIMIT}</ExecutionTimeLimit>`,
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXml(launcher)}</Command>`,
    `      <Arguments>${escapeXml(args)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(pdHome)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

/** XML-unescape a scalar element's text content. */
function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** First `<tag>text</tag>` inside a scope fragment, or null. */
function xmlElement(scope: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(scope);
  return match === null ? null : unescapeXml(match[1] ?? '');
}

/**
 * Actions completeness (task review §4): parse the WHOLE `<Actions>`
 * block. Our task declares exactly ONE `<Exec>` action — a matching first
 * Exec plus extra `<Exec>`s or any non-Exec action (ComHandler,
 * ShowMessage, SendEmail) is a FOREIGN task. Every action tag anywhere
 * inside Actions counts; forged content in comments still trips the
 * count (conservative refusal).
 */
function taskActionsExec(xml: string): { ok: true; exec: string } | { ok: false; detail: string } {
  const actionsMatch = /<Actions\b[^>]*>([\s\S]*?)<\/Actions>/i.exec(xml);
  if (actionsMatch === null) return { ok: false, detail: 'no_actions_block' };
  const scope = actionsMatch[1] ?? '';
  const actionTags = [...scope.matchAll(/<(Exec|ComHandler|ShowMessage|SendEmail)\b/gi)].map((m) => m[1] ?? '');
  const execBlocks = [...scope.matchAll(/<Exec\b[^>]*>([\s\S]*?)<\/Exec>/gi)].map((m) => m[1] ?? '');
  if (execBlocks.length !== 1 || actionTags.length !== 1 || actionTags[0]?.toLowerCase() !== 'exec') {
    return { ok: false, detail: `unexpected_actions:${actionTags.join('+') || 'none'}` };
  }
  return { ok: true, exec: execBlocks[0] ?? '' };
}

/**
 * `<UserId>` values inside `<LogonTrigger>` blocks only. PD declares the
 * interactive principal in the LogonTrigger; a REAL Task Scheduler
 * export ALSO carries a `<Principal><UserId>` (SID form) outside the
 * trigger, so counting every UserId in the document wrongly rejects our
 * own tasks (real-CI evidence: principal_mismatch count=2). Foreign
 * ambiguity = zero or several UserIds *inside* the trigger.
 */
function taskPrincipalUsers(xml: string): string[] {
  const users: string[] = [];
  for (const trigger of xml.matchAll(/<LogonTrigger\b[^>]*>([\s\S]*?)<\/LogonTrigger>/gi)) {
    for (const user of (trigger[1] ?? '').matchAll(/<UserId>([\s\S]*?)<\/UserId>/gi)) {
      users.push(unescapeXml(user[1] ?? '').trim());
    }
  }
  return users;
}

/**
 * `<UserId>` values inside `<Principal>` blocks — the task's RUN-AS
 * account (exported in SID form). PD registers with
 * TASK_LOGON_INTERACTIVE_TOKEN for the registering user, so our own task
 * declares exactly ONE Principal whose UserId is that user's SID. An
 * admin may retarget a same-named task to another account while leaving
 * the Exec/WorkingDirectory/LogonTrigger intact (real-review evidence):
 * such a task is FOREIGN and must never be modified or deleted. Zero or
 * several Principal UserIds is likewise a definition PD did not write.
 */
function taskRunAsUsers(xml: string): string[] {
  const users: string[] = [];
  for (const principal of xml.matchAll(/<Principal\b[^>]*>([\s\S]*?)<\/Principal>/gi)) {
    for (const user of (principal[1] ?? '').matchAll(/<UserId>([\s\S]*?)<\/UserId>/gi)) {
      users.push(unescapeXml(user[1] ?? '').trim());
    }
  }
  return users;
}

interface PowerShellQueryBody {
  readonly found: boolean;
  readonly state?: string;
  readonly xml?: string;
  readonly lastRunAt?: string;
  readonly lastResult?: number | string;
  readonly nextRunTime?: string;
  /** SID of the account the query ran under — run-as ownership witness. */
  readonly currentUserSid?: string | null;
}

interface PowerShellErrorBody {
  readonly ok: false;
  readonly errorId: string;
  readonly message: string;
}

/** Runtime guard for the error envelope (untrusted parsed JSON, rc-1/rc-3). */
function isPowerShellError(body: unknown): body is PowerShellErrorBody {
  if (typeof body !== 'object' || body === null) return false;
  // `=== false` is own-property safe: an inherited `ok` reads undefined.
  return (body as Partial<PowerShellErrorBody>).ok === false;
}

function isPowerShellQueryBody(value: unknown): value is PowerShellQueryBody {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, 'found')) return false;
  return typeof (value as { found?: unknown }).found === 'boolean';
}

function isPowerShellErrorBodyValue(value: unknown): value is PowerShellErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  return (value as Partial<PowerShellErrorBody>).ok === false && typeof (value as { errorId?: unknown }).errorId === 'string';
}

/** The mutation scripts' success ack. */
interface PowerShellMutationAck {
  readonly done: boolean;
}

function isPowerShellMutationAck(value: unknown): value is PowerShellMutationAck {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, 'done')) return false;
  return typeof (value as { done?: unknown }).done === 'boolean';
}

type PowerShellJsonBody = PowerShellQueryBody | PowerShellErrorBody | PowerShellMutationAck;

function parsePowerShellJson(stdout: string): { ok: true; body: PowerShellJsonBody } | { ok: false; reason: string } {
  const cleaned = stdout.replace(/^\uFEFF/, '').trim();
  if (cleaned === '') return { ok: false, reason: 'powershell_empty_output' };
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (isPowerShellQueryBody(parsed) || isPowerShellErrorBodyValue(parsed) || isPowerShellMutationAck(parsed)) {
      return { ok: true, body: parsed };
    }
    return { ok: false, reason: 'powershell_unexpected_output_shape' };
  } catch (error) {
    return { ok: false, reason: `powershell_unparsable_output:${error instanceof Error ? error.message.slice(0, 80) : 'unknown'}` };
  }
}

/** PowerShell's "never run" sentinel timestamp — report null instead. */
const NEVER_RUN_YEAR_PREFIX = '1899';

/** Parse `<Interval>PT2M</Interval>` / `PT30S` from the exported task XML. */
export function parseWindowsIntervalMs(xml: string): number | null {
  const match = /<Interval>PT(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?<\/Interval>/i.exec(xml);
  if (match === null) return null;
  const minutes = match[1] !== undefined ? Number(match[1]) : 0;
  const seconds = match[2] !== undefined ? Number(match[2]) : 0;
  const ms = Math.round((minutes * 60 + seconds) * 1000);
  return ms > 0 ? ms : null;
}

function factsFromQuery(identity: SchedulerIdentity, body: PowerShellQueryBody): SchedulerFacts {
  if (!body.found) {
    return { platform: 'win32', taskName: identity.windowsTaskName, registered: false, enabled: false, triggerIntervalMs: null, lastRunAt: null, lastResult: null };
  }
  const state = typeof body.state === 'string' ? body.state : '';
  // 267011 (0x41303) = SCHED_S_TASK_HAS_NOT_RUN — the never-run signal that
  // survives locale-dependent timestamp sentinels (real hosts observed with
  // both 1899- and 1999-dated sentinels).
  const neverRan = String(body.lastResult ?? '') === '267011';
  const lastRunAt = !neverRan && typeof body.lastRunAt === 'string' && !body.lastRunAt.startsWith(NEVER_RUN_YEAR_PREFIX)
    ? body.lastRunAt
    : null;
  return {
    platform: 'win32',
    taskName: identity.windowsTaskName,
    registered: true,
    enabled: state === '' ? null : state !== 'Disabled',
    active: state === '' ? null : state === 'Running',
    triggerIntervalMs: typeof body.xml === 'string' ? parseWindowsIntervalMs(body.xml) : null,
    lastRunAt,
    lastResult: body.lastResult === undefined ? null : String(body.lastResult),
  };
}

export interface WindowsSchedulerDeps {
  readonly runner: SchedulerCommandRunner;
  readonly fileIo: SchedulerFileIo;
}

function queryScript(taskName: string): string {
  return `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
try {
  $task = $null
  try { $task = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -notmatch 'NotFound') { throw } }
  if ($null -eq $task) {
    [PSCustomObject]@{ found = $false } | ConvertTo-Json -Compress
  } else {
    $info = Get-ScheduledTaskInfo -TaskName '${taskName}'
    $xml = Export-ScheduledTask -TaskName '${taskName}'
    $lastRun = $null
    # 267011 (0x41303) = SCHED_S_TASK_HAS_NOT_RUN — the RELIABLE never-run
    # signal; the timestamp sentinel alone varies by locale/host (observed
    # 1899- AND 1999-dated sentinons on real hosts).
    if ($info.LastRunTime -and $info.LastTaskResult -ne 267011 -and $info.LastRunTime.Year -gt 1899) { $lastRun = $info.LastRunTime.ToString('o') }
    $lastResult = $null
    if ($null -ne $info.LastTaskResult) { $lastResult = [int64]$info.LastTaskResult }
    $nextRun = $null
    if ($info.NextRunTime -and $info.NextRunTime.Year -gt 1899) { $nextRun = $info.NextRunTime.ToString('o') }
    # The run-as ownership witness: the SID of the account this query
    # runs under, compared against the task's <Principal><UserId>.
    $currentUserSid = $null
    try { $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { $currentUserSid = $null }
    [PSCustomObject]@{ found = $true; state = [string]$task.State; xml = [string]$xml; lastRunAt = $lastRun; lastResult = $lastResult; nextRunTime = $nextRun; currentUserSid = $currentUserSid } | ConvertTo-Json -Compress
  }
} catch {
  [PSCustomObject]@{ ok = $false; errorId = $_.FullyQualifiedErrorId; message = $_.Exception.Message } | ConvertTo-Json -Compress
}
`.trim();
}

function mutationScript(body: string): string {
  return `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
try {
${body}
} catch {
  [PSCustomObject]@{ ok = $false; errorId = $_.FullyQualifiedErrorId; message = $_.Exception.Message } | ConvertTo-Json -Compress
}
`.trim();
}

export function createWindowsSchedulerAdapter(deps: WindowsSchedulerDeps): SchedulerAdapter {
  const { runner, fileIo } = deps;

  async function runPowerShell(script: string, extraEnv?: Readonly<Record<string, string>>): Promise<SchedulerCommandResult> {
    return runner.run('powershell.exe', [...POWERSHELL_ARGS_PREFIX, script], extraEnv);
  }

  /** Query the OS task. `not-found` is a normal verdict, everything else is structured. */
  async function queryTask(taskName: string): Promise<
    | { ok: true; body: PowerShellQueryBody }
    | { ok: false; kind: 'unavailable' | 'command_failed'; reason: string; nextAction: string }
  > {
    const result = await runPowerShell(queryScript(taskName));
    if (result.timedOut === true) {
      return { ok: false, kind: 'command_failed', reason: 'powershell_timeout', nextAction: 'The Task Scheduler query did not return in time; check powershell.exe availability and machine load, then retry.' };
    }
    if (result.spawnError !== undefined) {
      return { ok: false, kind: 'unavailable', reason: `powershell_unavailable:${result.spawnError.slice(0, 80)}`, nextAction: 'powershell.exe could not be started; the Windows scheduler adapter needs PowerShell (built into Windows).' };
    }
    const parsed = parsePowerShellJson(result.stdout);
    if (!parsed.ok) {
      return { ok: false, kind: 'command_failed', reason: parsed.reason, nextAction: 'The Task Scheduler PowerShell query returned unparsable output; re-run pd service status to see whether it is transient.' };
    }
    if (isPowerShellError(parsed.body)) {
      const errorId = parsed.body.errorId ?? 'unknown';
      // Permission denial must NEVER be reported as "not installed" (task §5).
      return {
        ok: false,
        kind: 'command_failed',
        reason: `scheduler_query_failed:${errorId}`,
        nextAction: `The Task Scheduler query failed (${errorId}: ${parsed.body.message ?? ''}). If this is an access-denied error, the task exists but this process may not read it — do not treat the install as unregistered.`,
      };
    }
    if (!isPowerShellQueryBody(parsed.body)) {
      return { ok: false, kind: 'command_failed', reason: 'powershell_unexpected_output_shape', nextAction: 'The Task Scheduler query returned an unexpected document shape; re-run pd service status to see whether it is transient.' };
    }
    return { ok: true, body: parsed.body };
  }

  /**
   * Fail-closed ownership check (task §5 review): the exported Task XML is
   * PARSED — Exec Command, Exec Arguments (decoded per the Win32 argv
   * rules), WorkingDirectory and the LogonTrigger principal are each
   * verified. A task whose definition merely CONTAINS our path strings
   * (foreign content with matching substrings) is foreign; a task whose
   * definition cannot be parsed at all is foreign too — PD never modifies
   * or deletes what it cannot prove is its own.
   */
  function ownershipVerdict(body: PowerShellQueryBody, registration: SchedulerRegistration): { ours: true; currentLauncher: boolean } | { ours: false; conflict: 'external'; detail: string } {
    if (!body.found || typeof body.xml !== 'string') return { ours: false, conflict: 'external', detail: 'no_exported_xml' };
    const exec = taskActionsExec(body.xml);
    if (!exec.ok) {
      return { ours: false, conflict: 'external', detail: `unparsable_exec:${exec.detail}` };
    }
    const command = xmlElement(exec.exec, 'Command');
    const argsText = xmlElement(exec.exec, 'Arguments');
    const workDir = xmlElement(exec.exec, 'WorkingDirectory');
    const principals = taskPrincipalUsers(body.xml);
    if (command === null || argsText === null || workDir === null) {
      const missing = [command === null ? 'Command' : '', argsText === null ? 'Arguments' : '', workDir === null ? 'WorkingDirectory' : ''].filter(Boolean).join('+');
      return { ours: false, conflict: 'external', detail: `unparsable_exec:${missing}` };
    }
    const execArgv = [command, ...windowsParseCommandLine(argsText)];
    const expectedArgv = nodeInvocation(registration);
    const legacyArgv = [registration.nodePath, ...schedulerInvocationArgs(registration)];
    const argvMatches = (expected: readonly string[]) => execArgv.length === expected.length
      && execArgv.every((token, index) => token.toLowerCase() === expected[index]?.toLowerCase());
    const [, payload] = execArgv;
    const launcherVersion = managedLauncherVersion(registration, command);
    const wrapperMatches = execArgv.length === 2
      && launcherVersion !== undefined
      && typeof payload === 'string' && /^(?:[0-9a-f]{4})+$/i.test(payload)
      && (() => {
        const decoded = windowsParseCommandLine(Buffer.from(payload, 'hex').toString('utf16le'));
        return decoded.length === expectedArgv.length
          && decoded.every((token, index) => token.toLowerCase() === expectedArgv[index]?.toLowerCase());
      })();
    const execMatches = wrapperMatches || argvMatches(expectedArgv) || argvMatches(legacyArgv);
    const workDirMatches = workDir.toLowerCase() === registration.pdHome.toLowerCase();
    // The task must declare exactly ONE non-empty interactive user
    // principal on its logon trigger — zero or several inside the
    // trigger means a definition PD did not write.
    const principalMatches = principals.length === 1 && (principals[0] ?? '') !== '';
    // The run-as principal must be exactly ONE <Principal><UserId> and
    // equal the SID of the account this process runs under — otherwise
    // the task was retargeted to a foreign account (or the SID could not
    // be resolved) and the registration is not provably PD's.
    const runAs = taskRunAsUsers(body.xml);
    const sid = typeof body.currentUserSid === 'string' && body.currentUserSid !== '' ? body.currentUserSid : null;
    const runAsMatches = runAs.length === 1 && (runAs[0] ?? '') !== ''
      && sid !== null && (runAs[0] ?? '').toLowerCase() === sid.toLowerCase();
    if (execMatches && workDirMatches && principalMatches && runAsMatches) return { ours: true, currentLauncher: wrapperMatches && launcherVersion === LAUNCHER_DIRECTORY && fileIo.exists(command) };
    const detail = [
      execMatches ? '' : `argv_mismatch(expected ${expectedArgv.length} got ${execArgv.length})`,
      workDirMatches ? '' : 'workdir_mismatch',
      principalMatches ? '' : `principal_mismatch(count=${principals.length})`,
      runAsMatches ? '' : `runas_mismatch(count=${runAs.length}${sid === null ? ',sid_unresolved' : ''})`,
    ].filter(Boolean).join('+');
    return { ours: false, conflict: 'external', detail };
  }

  async function status(registration: SchedulerRegistration): Promise<SchedulerOperationResult> {
    const query = await queryTask(registration.identity.windowsTaskName);
    if (!query.ok) {
      return { ok: false, kind: query.kind, reason: query.reason, nextAction: query.nextAction };
    }
    return { ok: true, changed: false, facts: factsFromQuery(registration.identity, query.body) };
  }



  async function runMutation(
    registration: SchedulerRegistration,
    scriptBody: (taskName: string) => string,
    options?: { readonly extraEnv?: Readonly<Record<string, string>> },
  ): Promise<SchedulerOperationResult> {
    const taskName = registration.identity.windowsTaskName;
    const result = await runPowerShell(mutationScript(scriptBody(taskName)), options?.extraEnv);
    if (result.timedOut === true) {
      return { ok: false, kind: 'command_failed', reason: 'powershell_timeout', nextAction: 'The Task Scheduler mutation did not finish in time; re-run the command — operations are idempotent.' };
    }
    if (result.spawnError !== undefined) {
      return { ok: false, kind: 'unavailable', reason: `powershell_unavailable:${result.spawnError.slice(0, 80)}`, nextAction: 'powershell.exe could not be started; the Windows scheduler adapter needs PowerShell (built into Windows).' };
    }
    const parsed = parsePowerShellJson(result.stdout);
    if (!parsed.ok) {
      return { ok: false, kind: 'command_failed', reason: parsed.reason, nextAction: 'The Task Scheduler PowerShell mutation returned unparsable output; re-run the command and inspect the task with pd service status.' };
    }
    if (isPowerShellError(parsed.body)) {
      const errorId = parsed.body.errorId ?? 'unknown';
      return {
        ok: false,
        kind: 'command_failed',
        reason: `scheduler_mutation_failed:${errorId}`,
        nextAction: `The Task Scheduler operation failed (${errorId}: ${parsed.body.message ?? ''}). Nothing was silently skipped — re-run after fixing the cause; the operation is idempotent.`,
      };
    }
    const statusNow = await status(registration);
    if (!statusNow.ok) return statusNow;
    return { ...statusNow, changed: true };
  }

  /** Write the task XML under <pdHome>/service and Register-ScheduledTask it. */
  async function writeAndRegisterXml(
    registration: SchedulerRegistration,
    xml: string,
    mode: 'create' | 'update',
  ): Promise<SchedulerOperationResult> {
    const launcher = xmlElement(xml, 'Command');
    if (launcher === null || managedLauncherVersion(registration, launcher) !== LAUNCHER_DIRECTORY) {
      return { ok: false, kind: 'command_failed', reason: 'scheduler_launcher_invalid', nextAction: 'The generated Windows launcher path is invalid; no registration was changed.' };
    }
    const xmlDir = path.join(registration.pdHome, 'service');
    const xmlFile = path.join(xmlDir, 'scheduler-registration-win.xml');
    const mkdir = fileIo.mkdirs(xmlDir);
    if (!mkdir.ok) {
      return { ok: false, kind: 'command_failed', reason: `scheduler_xml_dir_unwritable:${mkdir.reason.slice(0, 80)}`, nextAction: `Could not prepare ${xmlDir}; check permissions and retry pd service install.` };
    }
    const written = fileIo.writeAtomic(xmlFile, xml);
    if (!written.ok) {
      return { ok: false, kind: 'command_failed', reason: `scheduler_xml_write_failed:${written.reason.slice(0, 80)}`, nextAction: `Could not write the task definition to ${xmlFile}; retry pd service install after fixing the filesystem issue.` };
    }
    // ITaskFolder::RegisterTask flags: TASK_CREATE(2) refuses an existing
    // task; TASK_UPDATE(4) rewrites the registration IN PLACE — a failed
    // update leaves the old task and its enabled state intact, unlike
    // Unregister→Register which deletes first (Register-ScheduledTask has
    // no overwrite flag — it fails with HRESULT 0x800700b7, and the
    // delete-first workaround risked losing the registration on failure).
    const taskFlags = mode === 'update' ? 4 : 2;
    const body = (name: string) => `
  # -Encoding UTF8: the definition is written UTF-8 without BOM; Windows
  # PowerShell 5.1 would otherwise decode it with the ANSI codepage and
  # corrupt CJK/special characters in install paths (task §3.2).
  # Windows PowerShell 5.1 includes the .NET Framework C# compiler. Never
  # launch a cached executable based on a writable sidecar or file name:
  # every registration gets a freshly compiled, uniquely named executable.
  # The previous registered action and its process are not overwritten.
  $launcher = $env:PD_TASK_LAUNCHER
  $launcherDir = Split-Path -Parent $launcher
  if (Test-Path -LiteralPath $launcherDir) { throw "PD quiet launcher path already exists" }
  $stage = Join-Path (Split-Path -Parent $launcherDir) ('compile-' + [Guid]::NewGuid().ToString('N'))
  try {
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    $stageExe = Join-Path $stage 'pd-service-launch.exe'
    # Windows legacy CodeDom can fail on long nested temporary paths. Use
    # the compiler bundled with this PowerShell runtime and explicit short
    # source/output paths in this same unique stage, rather than Add-Type's
    # implicit temporary files or any compiler discovered on PATH.
    $compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
    $sourceFile = Join-Path $stage 'launcher.cs'
    [IO.File]::WriteAllText($sourceFile, $env:PD_TASK_LAUNCHER_SOURCE, [Text.Encoding]::UTF8)
    $oldTemp = $env:TEMP
    $oldTmp = $env:TMP
    try {
      $env:TEMP = $stage
      $env:TMP = $stage
      $compilerOutput = & $compiler /nologo /noconfig /target:winexe "/out:$stageExe" $sourceFile 2>&1
      if ($LASTEXITCODE -ne 0) { throw ("PD Windows quiet launcher compilation failed: " + ($compilerOutput -join ' ')) }
    } finally {
      $env:TEMP = $oldTemp
      $env:TMP = $oldTmp
    }
    $probe = Start-Process -FilePath $stageExe -ArgumentList '--probe' -WorkingDirectory $env:PD_TASK_HOME -WindowStyle Hidden -Wait -PassThru
    if ($probe.ExitCode -ne 0) { throw "PD Windows quiet launcher unavailable (exit $($probe.ExitCode))" }
    [IO.Directory]::Move($stage, $launcherDir)
  } finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force -Recurse }
  }
  $xmlText = Get-Content -LiteralPath $env:PD_TASK_XML -Raw -Encoding UTF8
  $user = "$env:USERDOMAIN\\$env:USERNAME" -replace '&','&amp;'
  $xmlText = $xmlText.Replace('__PD_TASK_USER__', $user)
  $ts = New-Object -ComObject Schedule.Service
  $ts.Connect()
  # LogonType 3 = TASK_LOGON_INTERACTIVE_TOKEN (run as the registering
  # user, matching the XML's LogonTrigger principal).
  $ts.GetFolder('\\').RegisterTask('${name}', $xmlText, ${taskFlags}, $null, $null, 3, $null) | Out-Null
  [PSCustomObject]@{ done = $true } | ConvertTo-Json -Compress`;
    return runMutation(registration, body, { extraEnv: { PD_TASK_XML: xmlFile, PD_TASK_LAUNCHER: launcher, PD_TASK_LAUNCHER_SOURCE: WINDOWS_SCHEDULER_LAUNCHER, PD_TASK_HOME: registration.pdHome } });
  }

  return {
    platform: 'win32',

    async install(registration) {
      const taskName = registration.identity.windowsTaskName;
      const query = await queryTask(taskName);
      if (!query.ok) {
        return { ok: false, kind: query.kind, reason: query.reason, nextAction: query.nextAction };
      }
      if (query.body.found) {
        const ownership = ownershipVerdict(query.body, registration);
        if (!ownership.ours) {
          return {
            ok: false,
            kind: 'external_conflict',
            reason: 'scheduler_task_name_conflict_foreign_task',
            nextAction: `A Task Scheduler task named ${taskName} already exists but does not reference this PD install (${registration.pdHome}; verdict: ${ownership.detail}). PD never overwrites or deletes foreign registrations — remove or rename it manually, or inspect it with Export-ScheduledTask.`,
            facts: factsFromQuery(registration.identity, query.body),
          };
        }
        // Refresh our own registration (task §15 review): rewrite the
        // definition from the CURRENT OS state — interval + enabled
        // preserved, only the CLI entry/node path move forward — unless
        // the caller explicitly passed a new --interval-ms.
        const preservedInterval = typeof query.body.xml === 'string' && registration.intervalExplicit !== true
          ? parseWindowsIntervalMs(query.body.xml)
          : null;
        const effective: SchedulerRegistration = preservedInterval !== null
          ? { ...registration, intervalMs: preservedInterval }
          : registration;
        const wasEnabled = query.body.state !== '' && query.body.state !== 'Disabled';
        // An identical native registration already binds the current source and
        // exact runtime invocation. Leave its trigger phase intact and do not
        // compile another executable on each installer refresh.
        if (ownership.currentLauncher && typeof query.body.xml === 'string'
            && parseWindowsIntervalMs(query.body.xml) === effective.intervalMs) {
          return { ok: true, changed: false, facts: factsFromQuery(registration.identity, query.body) };
        }
        return writeAndRegisterXml(registration, buildWindowsTaskXml(effective, new Date(), wasEnabled), 'update');
      }

      return writeAndRegisterXml(registration, buildWindowsTaskXml(registration), 'create');
    },

    async enable(registration) {
      const taskName = registration.identity.windowsTaskName;
      const query = await queryTask(taskName);
      if (!query.ok) {
        return { ok: false, kind: query.kind, reason: query.reason, nextAction: query.nextAction };
      }
      if (!query.body.found) {
        return {
          ok: false,
          kind: 'unsafe_state',
          reason: 'scheduler_not_registered',
          nextAction: 'No scheduler registration exists for this install. Run pd service install first — enable never creates one.',
        };
      }
      const ownership = ownershipVerdict(query.body, registration);
      if (!ownership.ours) {
        return {
          ok: false,
          kind: 'external_conflict',
          reason: 'scheduler_task_name_conflict_foreign_task',
          nextAction: `The task named ${taskName} is not PD's own registration (verdict: ${ownership.detail}); PD refuses to modify it. Remove it manually if you own it.`,
          facts: factsFromQuery(registration.identity, query.body),
        };
      }
      if (query.body.state === 'Ready' || query.body.state === 'Running' || query.body.state === 'Queued') {
        return { ok: true, changed: false, facts: factsFromQuery(registration.identity, query.body) };
      }
      return runMutation(registration, (name) => `
  Enable-ScheduledTask -TaskName '${name}' | Out-Null
  [PSCustomObject]@{ done = $true } | ConvertTo-Json -Compress`);
    },

    async disable(registration) {
      const taskName = registration.identity.windowsTaskName;
      const query = await queryTask(taskName);
      if (!query.ok) {
        return { ok: false, kind: query.kind, reason: query.reason, nextAction: query.nextAction };
      }
      if (!query.body.found) {
        return {
          ok: false,
          kind: 'unsafe_state',
          reason: 'scheduler_not_registered',
          nextAction: 'No scheduler registration exists for this install; nothing to disable. Run pd service install first if you expected one.',
        };
      }
      const ownership = ownershipVerdict(query.body, registration);
      if (!ownership.ours) {
        return {
          ok: false,
          kind: 'external_conflict',
          reason: 'scheduler_task_name_conflict_foreign_task',
          nextAction: `The task named ${taskName} is not PD's own registration (verdict: ${ownership.detail}); PD refuses to modify it.`,
          facts: factsFromQuery(registration.identity, query.body),
        };
      }
      if (query.body.state === 'Disabled') {
        return { ok: true, changed: false, facts: factsFromQuery(registration.identity, query.body) };
      }
      return runMutation(registration, (name) => `
  Disable-ScheduledTask -TaskName '${name}' | Out-Null
  [PSCustomObject]@{ done = $true } | ConvertTo-Json -Compress`);
    },

    status,

    async uninstall(registration) {
      const taskName = registration.identity.windowsTaskName;
      const query = await queryTask(taskName);
      if (!query.ok) {
        return { ok: false, kind: query.kind, reason: query.reason, nextAction: query.nextAction };
      }
      if (!query.body.found) {
        // Idempotent no-op: nothing registered, nothing to remove.
        return { ok: true, changed: false, facts: factsFromQuery(registration.identity, query.body) };
      }
      const ownership = ownershipVerdict(query.body, registration);
      if (!ownership.ours) {
        return {
          ok: false,
          kind: 'external_conflict',
          reason: 'scheduler_task_name_conflict_foreign_task',
          nextAction: `A task named ${taskName} exists but does not reference this PD install (verdict: ${ownership.detail}); PD never deletes foreign registrations. Inspect it with Export-ScheduledTask and remove it manually if you own it.`,
          facts: factsFromQuery(registration.identity, query.body),
        };
      }
      // Stop future triggers first, then remove the registration (task §5).
      return runMutation(registration, (name) => `
  Disable-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue | Out-Null
  Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false
  [PSCustomObject]@{ done = $true } | ConvertTo-Json -Compress`);
    },
  };
}
