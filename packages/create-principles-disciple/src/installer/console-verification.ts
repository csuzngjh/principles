import { existsSync } from 'fs';
import { randomInt, randomUUID } from 'node:crypto';
import * as path from 'path';
import * as http from 'http';
import { spawn, type ChildProcess } from 'child_process';
import { logger } from '../utils/logger.js';
import { getInstalledPdCliDir, getInstalledConsoleDir } from '../mvp-config.js';
import { type HostSelection } from '../installers/index.js';
import { getWorkbuddyWorkspaceDir } from '@principles/install-layout';

const CONSOLE_HEALTH_CHECK_TIMEOUT_MS = 8_000;

const CONSOLE_WARMUP_TIME_MS = 6_000;

/**
 * How long the verification probe may wait for the spawned console to become
 * READY, and how it polls. Production values are the historical budget: the
 * probe used to sleep the WHOLE 6 s before the first (and only) health request,
 * which made every real install test pay 6 s per port attempt even though the
 * console answers in ~1 s. Polling keeps the same maximum wait (6 s budget +
 * the existing 8 s request timeout) but returns as soon as the launched child
 * proves its identity — or as soon as the port is answered by a responder that
 * is NOT this launch (a different responder on the same port will never start
 * echoing this attempt's nonce, so retrying it would only burn the budget).
 *
 * Injectable for tests (`verifyConsole(dir, policy)`), production default
 * unchanged.
 */
export interface ConsoleReadyProbePolicy {
  /** Maximum time to wait for the first usable response from the child. */
  warmupBudgetMs: number;
  /** Delay between connection attempts while the child is still booting. */
  pollIntervalMs: number;
  /** Per-request timeout once the port answers. */
  healthTimeoutMs: number;
}

const DEFAULT_CONSOLE_READY_PROBE_POLICY: ConsoleReadyProbePolicy = {
  warmupBudgetMs: CONSOLE_WARMUP_TIME_MS,
  pollIntervalMs: 250,
  healthTimeoutMs: CONSOLE_HEALTH_CHECK_TIMEOUT_MS,
};

// P0-2 (SPEC v1.2 §5 step 6): bounded exit-join windows for the verification
// child — SIGTERM wait, then SIGKILL wait. Bounded so a wedged child can never
// hang the install forever; the join RESULT (not a guess) decides whether
// destructive directory operations may proceed.
export const CONSOLE_CHILD_GRACEFUL_EXIT_TIMEOUT_MS = 5_000;

export const CONSOLE_CHILD_KILL_EXIT_TIMEOUT_MS = 5_000;

// 端口范围常量。PD_CONSOLE_PORT_BASE 允许在操作系统保留了大段端口
// (如 Windows excludedportrange) 的机器上整体平移探测窗口；未设置时
// 保持历史默认 3100–3199。resolveConsolePortBase() 是唯一 resolved
// base：安装验证窗口、console 健康检查、autolaunch 扫描、测试全部
// 消费它——任何新窗口不得再硬编码第二个 base。
export function resolveConsolePortBase(): number {
  const raw = process.env.PD_CONSOLE_PORT_BASE;
  if (raw === undefined) return 3100;
  // Number() (not parseInt) so '3300.5' is rejected instead of silently
  // truncating to 3300.
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65000) {
    throw new Error(`PD_CONSOLE_PORT_BASE must be an integer in [1024, 65000], got: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

const CONSOLE_PORT_RANGE_MIN = resolveConsolePortBase();

const CONSOLE_PORT_RANGE_MAX = CONSOLE_PORT_RANGE_MIN + 99;

// Task 8: auto-launch console via `pd console open` after successful install.
// Derived from the SAME resolved base as the verification window above.
const CONSOLE_AUTOLAUNCH_BASE_PORT = CONSOLE_PORT_RANGE_MIN;

const CONSOLE_AUTOLAUNCH_PORT_SCAN_LIMIT = 20;

// base..base+19 (matches pd console open PORT_FALLBACK_LIMIT)
const CONSOLE_AUTOLAUNCH_READY_TIMEOUT_MS = 12_000;

const CONSOLE_AUTOLAUNCH_POLL_INTERVAL_MS = 500;

export const CONSOLE_PORT_MAX_RETRIES = 3;

// ─── PRI-1069 / PRI-1070 (G1, SPEC v1.2): child lifecycle + probe identity ───

export interface ChildJoinResult {
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly escalation: 'already_exited' | 'sigterm' | 'sigkill';
}

/**
 * P0-2 (SPEC v1.2 §5 step 6 / invariant I-4): terminate a child and WAIT for
 * its real exit event before anyone touches the directories it may hold.
 *
 * Discipline proven by the R8 Windows experiment (2026-11-02, real
 * better-sqlite3 .node): subscribing to 'exit' AFTER the kill signal loses
 * the event — the listener must be attached BEFORE the signal is sent.
 * Graceful SIGTERM first, bounded wait, then SIGKILL, then a second bounded
 * wait. If even that does not confirm exit, `exited: false` is returned and
 * the caller MUST NOT perform destructive directory operations (defer to a
 * recovery state instead).
 */
export async function terminateAndJoinChild(
  child: ChildProcess,
  options: { gracefulTimeoutMs?: number; killTimeoutMs?: number } = {},
): Promise<ChildJoinResult> {
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? CONSOLE_CHILD_GRACEFUL_EXIT_TIMEOUT_MS;
  const killTimeoutMs = options.killTimeoutMs ?? CONSOLE_CHILD_KILL_EXIT_TIMEOUT_MS;
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exited: true, exitCode: child.exitCode, signal: child.signalCode, timedOut: false, escalation: 'already_exited' };
  }
  const joinExit = (ms: number): Promise<{ code: number | null; signal: string | null } | 'timeout'> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), ms);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  try { child.kill('SIGTERM'); } catch { /* already gone — the join decides */ }
  let joined = await joinExit(gracefulTimeoutMs);
  if (joined !== 'timeout') {
    return { exited: true, exitCode: joined.code, signal: joined.signal, timedOut: false, escalation: 'sigterm' };
  }
  try { child.kill('SIGKILL'); } catch { /* already gone — the join decides */ }
  joined = await joinExit(killTimeoutMs);
  if (joined !== 'timeout') {
    return { exited: true, exitCode: joined.code, signal: joined.signal, timedOut: true, escalation: 'sigkill' };
  }
  return { exited: false, exitCode: null, signal: null, timedOut: true, escalation: 'sigkill' };
}

/** One probe attempt's diagnostics (SPEC v1.2 §14: attempt-level records;
 * the nonce VALUE itself is never recorded — only the match outcome). */
export interface ConsoleVerifyAttempt {
  readonly port: number;
  readonly pid: number | null;
  readonly outcome:
    | 'verified'
    | 'identity_mismatch'
    | 'http_error_status'
    | 'bad_body'
    | 'request_error'
    | 'child_exited_early'
    | 'join_failed';
  readonly httpStatus?: number;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly stderrTail?: string;
  readonly detail?: string;
}

export class ConsoleVerifyError extends Error {
  readonly attempts: readonly ConsoleVerifyAttempt[];
  readonly hadJoinFailure: boolean;

  constructor(message: string, attempts: readonly ConsoleVerifyAttempt[]) {
    super(message);
    this.name = 'ConsoleVerifyError';
    this.attempts = attempts;
    this.hadJoinFailure = attempts.some((attempt) => attempt.outcome === 'join_failed');
  }
}

/**
 * PD Console health shape (rc-5: Object.hasOwn for untrusted keys).
 *
 * P1-B: `data.overall` is the PD-specific discriminative field — the generic
 * { success: true } envelope alone matches any service.
 *
 * (Hoisted above the G1 P0-1 identity verifier — its first caller in file
 * order — for no-use-before-define discipline; the autolaunch probe below
 * shares this same shape contract.)
 */
function isLaunchedConsoleHealth(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  if (!Object.hasOwn(payload, 'success') || Reflect.get(payload, 'success') !== true) return false;
  if (!Object.hasOwn(payload, 'data')) return false;
  const data = Reflect.get(payload, 'data');
  if (typeof data !== 'object' || data === null) return false;
  if (!Object.hasOwn(data, 'overall')) return false;
  const overall = Reflect.get(data, 'overall');
  return overall === 'healthy' || overall === 'degraded' || overall === 'error';
}

/** P0-1 (SPEC v1.2 §7 / invariant I-3): the response must prove it came from
 * THIS child — a one-shot nonce injected through the child env and echoed by
 * /api/health. An old console, another local service, or a proxy returning
 * 200+JSON cannot know the value, so they all fail closed here. The nonce
 * value never enters logs or diagnostics. */
function isVerifiedConsoleIdentity(payload: unknown, expectedNonce: string): boolean {
  if (!isLaunchedConsoleHealth(payload)) return false;
  const data = Reflect.get(payload as object, 'data');
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  if (!Object.hasOwn(data, 'verifyNonce')) return false;
  return Reflect.get(data, 'verifyNonce') === expectedNonce;
}

type ConsoleHealthProbe =
  | { responded: false; ok: false; reason: string; reasonKind: 'request_error'; httpStatus?: undefined }
  | { responded: true; ok: boolean; reason: string; reasonKind: 'http_error_status' | 'bad_body' | 'request_error' | 'identity_mismatch'; httpStatus?: number };

/**
 * One `/api/health` request against a spawned console attempt.
 *
 * `responded` separates "nothing is listening yet" (retry within the warmup
 * budget) from "something answered" (classify immediately — a responder that
 * cannot echo this launch's nonce will never start doing so).
 */
async function probeConsoleHealthOnce(port: number, nonce: string, timeoutMs: number): Promise<ConsoleHealthProbe> {
  const healthUrl = new URL('/api/health', `http://127.0.0.1:${port}`);
  let result: { statusCode: number; body: string };
  try {
    result = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.get(healthUrl, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
        });
      });
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('health check timeout')); });
    });
  } catch (e) {
    return {
      responded: false,
      ok: false,
      reason: `Console health check failed on port ${port}: ${e instanceof Error ? e.message : String(e)}`,
      reasonKind: 'request_error',
    };
  }

  const {statusCode} = result;
  if (statusCode !== 200) {
    // SPEC v1.2 §14: a 502 (or any non-200) is recorded as an observed fact
    // with UNKNOWN attribution — we do NOT guess whether the responder was PD,
    // a proxy, or another local service (PRI-1069).
    return {
      responded: true,
      ok: false,
      httpStatus: statusCode,
      reason: `Console /api/health returned HTTP ${statusCode} (expected 200); responder identity unknown`,
      reasonKind: 'http_error_status',
    };
  }
  if (!result.body || result.body.trim().length === 0) {
    return { responded: true, ok: false, httpStatus: statusCode, reason: 'Console /api/health returned empty body', reasonKind: 'bad_body' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.body);
  } catch {
    return { responded: true, ok: false, httpStatus: statusCode, reason: 'Console /api/health returned malformed JSON', reasonKind: 'bad_body' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { responded: true, ok: false, httpStatus: statusCode, reason: 'Console /api/health returned non-object JSON', reasonKind: 'bad_body' };
  }
  if (!isVerifiedConsoleIdentity(parsed, nonce)) {
    // P0-1 fail-closed: a 200 JSON object that cannot echo THIS attempt's
    // nonce is some other responder (old console, foreign local service,
    // proxy) — never "verified".
    return {
      responded: true,
      ok: false,
      httpStatus: statusCode,
      reason: 'Health responder did not prove this launch instance (nonce/shape mismatch) — rejected',
      reasonKind: 'identity_mismatch',
    };
  }
  return { responded: true, ok: true, httpStatus: statusCode, reason: '', reasonKind: 'bad_body' };
}

/**
 * Waits until the spawned console is READY (answers) or the warmup budget runs
 * out, checking after every attempt whether the child exited early.
 *
 * Two outcomes end the wait early:
 *   - a VERIFIED response (200 + this launch's nonce) -> ready;
 *   - an identity MISMATCH (200 without the nonce) -> a foreign responder owns
 *     the port; it will never echo this attempt's nonce, so retrying only burns
 *     the budget (this is the fail-closed P0-1 case).
 * A non-200 answer or a transport error keeps polling: a console that binds its
 * port before its routes are mounted must not be misread as "not PD", and a
 * port that is not listening yet is simply still booting. Never reports
 * success: readiness still has to pass the identity check.
 */
async function probeConsoleReadiness(args: {
  port: number;
  nonce: string;
  policy: ConsoleReadyProbePolicy;
  hasChildExited: () => boolean;
}): Promise<{ kind: 'exited' } | { kind: 'timeout' | 'responded'; probe: ConsoleHealthProbe }> {
  const { port, nonce, policy, hasChildExited } = args;
  const budgetMs = Math.max(0, policy.warmupBudgetMs);
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (hasChildExited()) return { kind: 'exited' };
    const probe = await probeConsoleHealthOnce(port, nonce, policy.healthTimeoutMs);
    if (probe.responded && (probe.ok || probe.reasonKind === 'identity_mismatch')) {
      return { kind: 'responded', probe };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { kind: 'timeout', probe };
    await new Promise<void>((resolve) => { setTimeout(resolve, Math.min(policy.pollIntervalMs, remaining)); });
  }
}

/** Exported for real-subprocess tests (tests/console-verify-identity.test.ts). */
export async function verifyConsole(
  workspaceDir: string,
  probePolicy: Partial<ConsoleReadyProbePolicy> = {},
): Promise<{ ok: boolean; url: string; process: ChildProcess | null; attempts: readonly ConsoleVerifyAttempt[]; unconfirmedChildren: readonly ChildProcess[] }> {
  const policy: ConsoleReadyProbePolicy = { ...DEFAULT_CONSOLE_READY_PROBE_POLICY, ...probePolicy };
  const consoleDest = getInstalledConsoleDir();
  const serverEntry = path.join(consoleDest, 'dist', 'server.js');

  if (!existsSync(serverEntry)) {
    return { ok: false, url: '', process: null, attempts: [{ port: 0, pid: null, outcome: 'child_exited_early', detail: 'Console server entry not found' }], unconfirmedChildren: [] };
  }

  // EP-06 regression guard (PR #1169): verify the web UI bundle exists BEFORE
  // spawning the server. Without dist/web/index.html the server returns 404
  // "Run npm run build:ui first" on every route — a fatal first-impression bug
  // for new users. npm install --ignore-scripts can remove dist/ in edge cases.
  const webIndex = path.join(consoleDest, 'dist', 'web', 'index.html');
  if (!existsSync(webIndex)) {
    return { ok: false, url: '', process: null, attempts: [{ port: 0, pid: null, outcome: 'child_exited_early', detail: 'Console web UI (dist/web/index.html) not found — bundle may be corrupted or npm install removed dist/.' }], unconfirmedChildren: [] };
  }

  // Build a shuffled port list to avoid retrying the same port
  const portRange: number[] = [];
  for (let p = CONSOLE_PORT_RANGE_MIN; p <= CONSOLE_PORT_RANGE_MAX; p++) portRange.push(p);
  for (let i = portRange.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const a = portRange[i];
    const b = portRange[j];
    if (a === undefined || b === undefined) continue;
    portRange[i] = b;
    portRange[j] = a;
  }
  const portsToTry = portRange.slice(0, CONSOLE_PORT_MAX_RETRIES);

  const attempts: ConsoleVerifyAttempt[] = [];
  // Probe children whose exit could NOT be confirmed (join_failed). They stay
  // owned by the caller even when a later port attempt verifies — an orphan
  // probe child holding runtime-tree handles must never be dropped on the
  // floor (review 2026-11-02, Major: verifyConsole success path).
  const unconfirmedChildren: ChildProcess[] = [];

  for (const port of portsToTry) {
    // P0-1: fresh one-shot nonce per attempt (SPEC v1.2 §14), injected via
    // the parent env so the spawn below (env: { ...process.env }) passes it
    // to the child. Never argv (visible in process listings), never logged.
    // Cleared at every attempt exit below; attempts are strictly serial.
    const nonce = randomUUID();
    process.env.PD_CONSOLE_VERIFY_NONCE = nonce;
    const child = spawn(process.execPath, [serverEntry, '--workspace', workspaceDir, '--port', String(port), '--host', '127.0.0.1'], {
      stdio: 'pipe',
      env: { ...process.env },
      detached: false,
      // The installer may run with no console at all (the detached update
      // executor, the Companion); an unhidden probe console would pop a
      // visible terminal window on every attempt.
      windowsHide: true,
    });

    let childExited = false;
    let childExitCode: number | null = null;
    let childExitSignal: string | null = null;
    let childStderr = '';
    child.on('exit', (code, signal) => {
      childExited = true;
      childExitCode = code;
      childExitSignal = signal;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (childStderr.length < 4000) childStderr += chunk.toString();
    });

    const readiness = await probeConsoleReadiness({ port, nonce, policy, hasChildExited: () => childExited });

    if (readiness.kind === 'exited') {
      delete process.env.PD_CONSOLE_VERIFY_NONCE;
      attempts.push({ port, pid: child.pid ?? null, outcome: 'child_exited_early', exitCode: childExitCode, signal: childExitSignal, stderrTail: childStderr.slice(-300) });
      continue; // Try next port
    }

    const healthUrl = new URL('/api/health', `http://127.0.0.1:${port}`);
    const {probe} = readiness;
    const ok = probe.responded && probe.ok;
    const {reasonKind} = probe;
    const httpStatus = probe.responded ? probe.httpStatus : undefined;
    // A never-ready child keeps the historical diagnostic: the last transport
    // error plus the child's stderr tail.
    const reason = probe.responded ? probe.reason : `${probe.reason}. Stderr: ${childStderr.slice(-300)}`;

    if (!ok) {
      // P0-2: bounded terminate + REAL exit join before moving on; the child
      // may hold native-module handles inside the runtime tree a later
      // restore would rename/delete (R8: a mapped .node kills rmSync with
      // EPERM, while a same-volume directory rename survives).
      const join = await terminateAndJoinChild(child);
      delete process.env.PD_CONSOLE_VERIFY_NONCE;
      const outcome: ConsoleVerifyAttempt['outcome'] = join.exited ? reasonKind : 'join_failed';
      if (!join.exited) unconfirmedChildren.push(child);
      attempts.push({
        port,
        pid: child.pid ?? null,
        outcome,
        httpStatus,
        exitCode: join.exitCode,
        signal: join.signal,
        stderrTail: childStderr.slice(-300),
        ...(join.exited
          ? (reason.length > 0 ? { detail: reason } : {})
          : { detail: `${reason}; child NOT confirmed exited after SIGKILL — destructive operations must be deferred` }),
      });
      // A join_failed attempt does NOT fail the whole probe — the next port
      // may still verify — but the unconfirmed child must stay owned: it is
      // carried out in `unconfirmedChildren` so the caller terminates (and
      // waits on) every probe child before any destructive directory op.
      continue; // Try next port
    }

    delete process.env.PD_CONSOLE_VERIFY_NONCE;
    attempts.push({ port, pid: child.pid ?? null, outcome: 'verified', httpStatus: 200 });
    return { ok: true, url: healthUrl.toString(), process: child, attempts, unconfirmedChildren };
  }

  return { ok: false, url: '', process: null, attempts, unconfirmedChildren };
}

// ─── Task 8: auto-launch console at end of successful install ────────────────

/**
 * Task 8: Open the system browser to a URL. Minimal platform dispatch — NOT a
 * launcher subsystem. The console launcher (port detection, reuse, health) is
 * `pd console open` (handleConsoleOpen), reused via spawn in autoLaunchConsole.
 *
 * Best-effort: failures are reported but do not crash the installer.
 */
function openBrowserForOnboarding(url: string): { opened: boolean; reason?: string } {
  let cmd: string;
  let args: string[];
  if (process.platform === 'win32') {
    cmd = process.env.ComSpec || 'cmd.exe';
    args = ['/c', 'start', '""', url];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    // P2-E: handle async spawn errors (ENOENT, EACCES) — without this,
    // the process emits an unhandled 'error' event that crashes Node.
    child.on('error', (err) => {
      logger.warn(`Browser launch failed asynchronously: ${err.message}`);
    });
    child.unref();
    return { opened: true };
  } catch (err) {
    return { opened: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

interface HealthProbeResponse {
  readonly status: number;
  readonly payload: unknown;
}

function requestConsoleHealth(
  port: number,
  timeoutMs: number,
): Promise<HealthProbeResponse | null> {
  return new Promise((resolve) => {
    const req = http.get(
      `http://127.0.0.1:${port}/api/health`,
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          let payload: unknown;
          try { payload = JSON.parse(Buffer.concat(chunks).toString()); } catch { payload = undefined; }
          resolve({ status: res.statusCode ?? 0, payload });
        });
      },
    );
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
  });
}

/**
 * Is the console READY on this port? A single bare GET is enough now: the
 * Console has no credential, so a 200 with a healthy envelope (and the
 * launcher's one-shot nonce where required) is the whole proof.
 */
async function probeAutolaunchHealth(
  port: number,
  timeoutMs = 1500,
): Promise<boolean> {
  const response = await requestConsoleHealth(port, timeoutMs);
  return response !== null && response.status === 200 && isLaunchedConsoleHealth(response.payload);
}

/**
 * Task 8: Auto-launch the PD Console at the end of a successful install by
 * reusing `pd console open` (handleConsoleOpen). Spawns it detached so the
 * console survives installer exit, then opens the browser to /welcome.
 *
 * EP-03: on failure, returns consoleUrl=undefined + fallbackAction so the user
 *        is never left without a way to reach the console.
 * EP-04: detached + unref keeps the console running after the installer exits.
 * EP-06: reuses pd-cli's handleConsoleOpen via the CLI entry — no new launcher.
 */
/**
 * WorkBuddy remediation (review 2026-10-13 §4 P1): the auto-launched Console,
 * canary and manual-open instructions must manage the directory the host's
 * hook/worker actually read. For the WorkBuddy host that is the dedicated
 * governance workspace (SPEC §4.1) — NOT the project directory, which is only
 * the task project path. Other hosts keep the project workspace.
 */
export function resolveConsoleWorkspaceDir(
  host: HostSelection | undefined,
  projectWorkspaceDir: string,
  homeDir: string,
): string {
  return host === 'workbuddy' ? getWorkbuddyWorkspaceDir(homeDir, process.env.WORKBUDDY_CONFIG_DIR) : projectWorkspaceDir;
}

export async function autoLaunchConsole(workspaceDir: string): Promise<{ consoleUrl?: string; fallbackAction?: string; manualOpenCommand: string }> {
  const manualOpenCommand = `pd console open --workspace "${workspaceDir}"`;
  // Test/smoke seam (mirrors PD_SKIP_GLOBAL_SHIM): isolated installs (release
  // smoke, upgrade gate) must not spawn a detached console that holds the
  // installed files open or pops a browser.
  if (process.env.PD_SKIP_CONSOLE_AUTOLAUNCH === '1' || process.env.PD_SKIP_CONSOLE_AUTOLAUNCH === 'true') {
    logger.info('Skipping console auto-launch (PD_SKIP_CONSOLE_AUTOLAUNCH set).');
    return { manualOpenCommand };
  }
  const pdCliEntry = path.join(getInstalledPdCliDir(), 'dist', 'index.js');
  if (!existsSync(pdCliEntry)) {
    return { manualOpenCommand, fallbackAction: `${manualOpenCommand} (auto-launch skipped: pd CLI entry not found)` };
  }

  // Spawn `pd console open` detached — reuses handleConsoleOpen (port detection,
  // reuse, health). --no-browser because we open /welcome ourselves.
  const launchArgs = [pdCliEntry, 'console', 'open', '--workspace', workspaceDir, '--no-browser'];
  const child = spawn(
    process.execPath,
    launchArgs,
    {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' },
    },
  );
  child.unref();

  // Wait for the console to become ready (bounded poll on
  // CONSOLE_AUTOLAUNCH_BASE_PORT..+CONSOLE_AUTOLAUNCH_PORT_SCAN_LIMIT-1).
  const deadline = Date.now() + CONSOLE_AUTOLAUNCH_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (let i = 0; i < CONSOLE_AUTOLAUNCH_PORT_SCAN_LIMIT; i++) {
      const port = CONSOLE_AUTOLAUNCH_BASE_PORT + i;

      if (await probeAutolaunchHealth(port)) {
        // HashRouter: client-side routes live under /#/ — server only serves /,
        // anything else (incl. /welcome) is treated as an API path and returns
        // 404 not_found. Must open /#/welcome so the browser loads index.html
        // first, then React Router handles the hash segment client-side.
        const consoleUrl = `http://127.0.0.1:${port}/#/welcome`;
        const browserResult = openBrowserForOnboarding(consoleUrl);
        if (!browserResult.opened) {
          // EP-03: browser failed but console is up — surface the URL + reason.
          return { consoleUrl, manualOpenCommand, fallbackAction: `Console ready at ${consoleUrl} (browser auto-open failed: ${browserResult.reason ?? 'unknown'} — open the URL manually)` };
        }
        return { consoleUrl, manualOpenCommand };
      }
    }

    await new Promise((r) => setTimeout(r, CONSOLE_AUTOLAUNCH_POLL_INTERVAL_MS));
  }

  // EP-03: console did not become ready — provide manual launch instruction.
  return { manualOpenCommand, fallbackAction: `${manualOpenCommand} (auto-launch did not become ready in time; run manually)` };
}
