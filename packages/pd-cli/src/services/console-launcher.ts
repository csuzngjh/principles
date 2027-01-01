/**
 * PD Console Launcher — seed-friendly Console startup with port detection,
 * reuse, and browser opening.
 *
 * PRI-300 MVP UX:
 *   - Default port 3100; auto-falls back to next available if 3100 is busy
 *   - Reuses a running Console if one is already serving on the chosen port
 *   - Refuses non-loopback hosts (ERR-049 loopback safety)
 *   - Opens the system browser on success (skipped under --json)
 *   - Emits `reason` + `nextAction` for every failure
 *
 * Constraints (no daemonization, no public bind, no manual port):
 *   - Does NOT start a background service
 *   - Does NOT bind to non-loopback hosts
 *   - Does NOT require user-configured ports (uses 3100 then 3101..)
 */

import * as net from 'net';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as childProcess from 'child_process';
import { CONSOLE_AGGREGATION_PROTOCOL_VERSION, deriveWorkspaceRefOfDirectory } from '@principles/install-layout';

// ─── Public types ────────────────────────────────────────────────────────────

export type ConsoleStatus = 'reused' | 'started' | 'failed' | 'refused';
/**
 * The Console has no application-level credential any more, so this value is
 * always `no_auth`. It is still reported on the launch result because the
 * already-shipped Companion builds (before the token removal) compare it with
 * their own expectation; omitting it makes them report
 * `console_authentication_mode_mismatch: expected=no_auth, actual=unverified`
 * and refuse to attach. New code must not use it for any decision.
 */
export type ConsoleAuthenticationMode = 'authenticated' | 'no_auth';
export interface ConsoleLaunchResult {
  status: ConsoleStatus;
  url: string;
  port: number;
  host: string;
  workspaceDir: string;
  reason?: string;
  nextAction?: string;
  /** True when an existing console was detected and reused. */
  reused: boolean;
  /** True when a browser should/has been opened (skipped in --json mode). */
  browserOpened: boolean;
  /**
   * Authentication posture reported by the server's `/api/health`, echoed back
   * for older Companion builds. Present for successful launch/reuse.
   */
  authenticationMode?: ConsoleAuthenticationMode;
  /**
   * PID of the freshly spawned console server process. Present only when
   * status === 'started'; absent on 'reused' (the server was started by
   * another process, so this launcher cannot know its PID).
   */
  serverPid?: number;
  /**
   * Set when a stale console process was evicted from the bound port before
   * this launch — surfaced so the user knows a leftover process was replaced.
   */
  replacedStale?: StaleConsoleVerdict;
  /**
   * Aggregation protocol (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0),
   * present on every result of the normal entry. `workspaceRef` and
   * `bindingRevision` name the explicit target when one was addressed;
   * `pageUrl` is what to open — the base `url`, with the target addressed.
   */
  scopeMode?: ConsoleScope;
  /** Successful launch handshake, so the desktop can detect same-port process replacement. */
  installationId?: string;
  instanceId?: string;
  workspaceRef?: string;
  bindingRevision?: string;
  pageUrl?: string;
}

export interface ConsoleLaunchOptions {
  workspaceDir: string;
  /** Preferred port. Defaults to 3100. */
  preferredPort?: number;
  /** Optional override host. Must be loopback; non-loopback is refused. */
  host?: string;
  /** When true, the launcher does not open the browser. */
  skipBrowser?: boolean;
  /** Timeout in ms to wait for a freshly-spawned console to become ready. */
  readyTimeoutMs?: number;
}

/** Default port and fallback window — the single authority `pd health`'s console scan also derives from. */
export const DEFAULT_PORT = 3100;
const DEFAULT_HOST = '127.0.0.1';
export const PORT_FALLBACK_LIMIT = 20; // try 3100..3119 before giving up

// ─── Loopback safety (ERR-049) ──────────────────────────────────────────────

/** Returns true if the host resolves to a loopback address. */
export function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0:0:0:0:0:0:0:1' || host === '[0:0:0:0:0:0:0:1]') return true;
  // Reject any IPv4 host that doesn't start with 127.
  if (/^127\./.test(host)) return true;
  return false;
}

/**
 * Normalize loopback host for safe use in listen/http.request.
 * - [::1] → ::1 (strip brackets; Node net/http don't want brackets in host field)
 * - localhost, 127.x.x.x, ::1 → pass through
 * - non-loopback → return as-is (caller must reject via isLoopbackHost first)
 */
export function normalizeLoopbackHost(host: string): string {
  if (host === '[::1]') return '::1';
  return host;
}

/**
 * Build a valid Console URL from a normalized loopback host and port.
 * - IPv6 ::1 → http://[::1]:port (brackets required for valid URL)
 * - IPv4/localhost → http://host:port (unchanged)
 */
export function buildConsoleUrl(host: string, port: number): string {
  if (host === '::1') return `http://[::1]:${port}`;
  return `http://${host}:${port}`;
}

// ─── Port detection (ERR-022: bounded) ───────────────────────────────────────

/** Returns true if the port on the given host accepts a TCP connection. */
export async function isPortInUse(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  if (Object.hasOwn(globalThis, '__mockIsPortInUse')) {
    const mock = Reflect.get(globalThis, '__mockIsPortInUse') as (
      h: string,
      p: number,
      t?: number
    ) => Promise<boolean>;
    return mock(host, port, timeoutMs);
  }
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (inUse: boolean) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(inUse);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', (err: { code?: string; message?: string }) => {
      // ECONNREFUSED → port is free; EHOSTUNREACH/ENETUNREACH → also free.
      if (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH') {
        done(false);
      } else {
        done(false);
      }
    });
    try {
      socket.connect(port, host);
    } catch {
      done(false);
    }
  });
}

export interface HealthProbeOptions {
  host: string;
  port: number;
  timeoutMs?: number;
}

/**
 * Instance identity a PD console reports on /api/health. Absent on consoles
 * built before the field existed — treat those as opaque (legacy reuse).
 */
export interface ConsoleInstanceInfo {
  pid: number | null;
  serverEntry: string | null;
  webIndexExists: boolean | null;
  /** The workspace the answering console is bound to (added 2026-12-15 —
   * absent on older consoles, which therefore can never be silently reused). */
  workspaceDir?: string | null;
}

/**
 * The aggregation handshake of `/api/health`'s `instance` block (SPEC-PD-
 * MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0). Every field is `null` when the
 * responder did not report it — a pre-protocol build, a single-workspace
 * instance without the block — so a missing fact can never read as a match.
 */
export interface ConsoleInstanceIdentity {
  readonly installationId: string | null;
  readonly instanceId: string | null;
  readonly consoleVersion: string | null;
  readonly scopeMode: ConsoleScope | null;
  readonly aggregationProtocolVersion: number | null;
  readonly ownerScope: string | null;
  readonly bindingRevision: string | null;
}

/** What a console process says about itself: lifecycle facts plus the handshake. */
export interface ConsoleInstance extends ConsoleInstanceInfo {
  readonly identity: ConsoleInstanceIdentity;
}

/** Scope a Console is opened in: one bound workspace, or every target of the installation. */
export type ConsoleScope = 'single' | 'aggregate';

/** Probe a port to see if it serves a healthy PD Console. */
export interface ConsoleHealthProbeResult {
  healthy: boolean;
  authenticationMode?: ConsoleAuthenticationMode;
  instance?: ConsoleInstanceInfo;
  /** Present whenever `instance` is: the handshake fields, null where unreported. */
  identity?: ConsoleInstanceIdentity;
  reason?: string;
  failureKind?: 'invalid_response' | 'unreachable';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Narrows the handshake fields of a health payload (rc-1/rc-2/rc-4: the
 * answer comes from whatever process sits on the port). A field of the wrong
 * type is `null` — an absent fact — never coerced into a match.
 */
export function parseConsoleInstanceIdentity(instance: Record<string, unknown>): ConsoleInstanceIdentity {
  const version = instance.aggregationProtocolVersion;
  const scope = instance.scopeMode;
  return {
    installationId: readStringField(instance, 'installationId'),
    instanceId: readStringField(instance, 'instanceId'),
    consoleVersion: readStringField(instance, 'consoleVersion'),
    scopeMode: scope === 'single' || scope === 'aggregate' ? scope : null,
    aggregationProtocolVersion: typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : null,
    ownerScope: readStringField(instance, 'ownerScope'),
    bindingRevision: readStringField(instance, 'bindingRevision'),
  };
}

export async function probeConsoleHealth(opts: HealthProbeOptions): Promise<ConsoleHealthProbeResult> {
  const { host, port, timeoutMs = 1500 } = opts;

  if (Object.hasOwn(globalThis, '__mockProbeConsoleHealth')) {
    const mock = Reflect.get(globalThis, '__mockProbeConsoleHealth') as (
      o: HealthProbeOptions
    ) => Promise<ConsoleHealthProbeResult>;
    return mock(opts);
  }
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: '/api/health', method: 'GET', timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) {
          resolve({ healthy: false, reason: `console health endpoint returned status ${res.statusCode ?? 'no-status'}` });
          return;
        }
        let data = '';
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            const body: unknown = JSON.parse(data);
            if (isRecord(body)) {
              const isHealthy =
                (Object.hasOwn(body, 'healthy') && Reflect.get(body, 'healthy') === true) ||
                (Object.hasOwn(body, 'success') && Reflect.get(body, 'success') === true);
              if (isHealthy) {
                const dataValue = Object.hasOwn(body, 'data') ? Reflect.get(body, 'data') : undefined;
                const payloadRecord = isRecord(dataValue) ? dataValue : body;
                const mode = Reflect.get(payloadRecord, 'authenticationMode');
                const rawInstance = Reflect.get(payloadRecord, 'instance');
                const instance: ConsoleInstanceInfo | undefined = isRecord(rawInstance)
                  ? {
                      pid: typeof rawInstance.pid === 'number' ? rawInstance.pid : null,
                      serverEntry: typeof rawInstance.serverEntry === 'string' ? rawInstance.serverEntry : null,
                      webIndexExists: typeof rawInstance.webIndexExists === 'boolean' ? rawInstance.webIndexExists : null,
                      workspaceDir: typeof rawInstance.workspaceDir === 'string' ? rawInstance.workspaceDir : null,
                    }
                  : undefined;
                resolve({
                  healthy: true,
                  ...(mode === 'authenticated' || mode === 'no_auth' ? { authenticationMode: mode } : {}),
                  ...(instance !== undefined ? { instance } : {}),
                  ...(isRecord(rawInstance) ? { identity: parseConsoleInstanceIdentity(rawInstance) } : {}),
                });
              } else {
                resolve({ healthy: false, reason: 'console health JSON was missing healthy/success markers' });
              }
            } else {
              resolve({ healthy: false, reason: 'console health endpoint returned non-object JSON' });
            }
          } catch (err) {
            resolve({ healthy: false, reason: `failed to parse console health JSON: ${err instanceof Error ? err.message : String(err)}` });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ healthy: false, reason: 'console health probe timed out' });
    });
    req.on('error', (err: Error) => {
      resolve({ healthy: false, reason: `console health probe error: ${err.message}` });
    });
    req.end();
  });
}

/** The two probes the port mechanism needs — injectable, so the mechanism is tested without a socket. */
export interface PortProbeDeps {
  isPortInUse(host: string, port: number, timeoutMs?: number): Promise<boolean>;
  probeConsoleHealth(opts: HealthProbeOptions): Promise<ConsoleHealthProbeResult>;
}

const defaultPortProbeDeps: PortProbeDeps = { isPortInUse, probeConsoleHealth };

/** The first free port in [from .. from+limit), asked through `io`. */
async function scanForFreePort(io: PortProbeDeps, range: { readonly host: string; readonly from: number; readonly limit: number }): Promise<number | null> {
  for (let i = 0; i < range.limit; i++) {
    const candidate = range.from + i;
    if (candidate > 65535 || candidate < 1) {
      break;
    }
    if (!(await io.isPortInUse(range.host, candidate))) return candidate;
  }
  return null;
}

/** Find the first available port in [preferred..preferred+limit). */
export async function findAvailablePort(
  host: string,
  preferred: number,
  limit = PORT_FALLBACK_LIMIT,
): Promise<number | null> {
  return scanForFreePort(defaultPortProbeDeps, { host, from: preferred, limit });
}

// ─── Browser opener (best-effort, no throw) ──────────────────────────────────

/**
 * Validate a browser URL before it is handed to a system opener.
 * Only http/https targets are allowed — other schemes (file:, javascript:,
 * custom protocols) could be abused. This is the primary defense for the
 * win32 opener path, which no longer routes through a shell.
 */
function assertSafeBrowserUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl.trim().length === 0) {
    throw new Error('browser URL is empty');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`invalid browser URL: "${rawUrl}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`invalid browser URL: protocol must be http(s), got "${url.protocol}"`);
  }
  return url.toString();
}

/**
 * Open the system browser. Best-effort — failures are reported but do not
 * crash the launcher.
 *
 * Security: the URL is validated (http/https only) and every opener is
 * invoked with a parameterized `spawn` (no shell). In particular the win32
 * path uses `explorer.exe` with an argument array instead of the previous
 * `cmd.exe /c start "" <url>` form, which ran the URL through the cmd shell
 * and allowed shell metacharacters in the URL to be interpreted as commands
 * (command injection).
 */
export async function openBrowser(rawUrl: string): Promise<{ opened: boolean; reason?: string; nextAction?: string }> {
  const { spawn } = await import('child_process');
  const { platform } = process;

  let url: string;
  try {
    url = assertSafeBrowserUrl(rawUrl);
  } catch (err) {
    return {
      opened: false,
      reason: err instanceof Error ? err.message : String(err),
      nextAction: 'Use an http:// or https:// URL.',
    };
  }

  let cmd: string;
  let args: string[];

  if (platform === 'win32') {
    // Parameterized spawn (no shell): explorer.exe receives the validated
    // URL as a plain argument and opens it in the default browser.
    cmd = 'explorer.exe';
    args = [url];
  } else if (platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }

  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (result: { opened: boolean; reason?: string; nextAction?: string }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };

      timer = setTimeout(() => {
        child.unref();
        done({ opened: true });
      }, 1500);

      child.on('error', (err) => {
        done({
          opened: false,
          reason: `Failed to spawn browser process: ${err.message}`,
          nextAction: `Ensure your system has '${cmd}' available in PATH or open the URL manually.`
        });
      });

      child.on('close', (code) => {
        if (code === 0) {
          done({ opened: true });
        } else {
          done({
            opened: false,
            reason: `Browser command exited with code ${code}`,
            nextAction: `Open the URL manually: ${url}`
          });
        }
      });
    } catch (err) {
      resolve({
        opened: false,
        reason: err instanceof Error ? err.message : String(err),
        nextAction: 'Ensure child_process is available or open the URL manually.'
      });
    }
  });
}

// ─── Stale console detection & eviction ──────────────────────────────────────

/**
 * A healthy-answering console process can still be unusable: an orphaned
 * test/dev instance whose files were deleted underneath it (fixture cleanup,
 * interrupted update) serves /api/health from memory but 404s every page —
 * the "Run npm run build:ui first" trap. Reuse must only happen when the
 * responder proves its on-disk deployment is intact.
 */
export type StaleConsoleKind = 'orphaned_entry_removed' | 'web_bundle_missing';
export interface StaleConsoleVerdict {
  kind: StaleConsoleKind;
  pid: number;
  serverEntry: string;
}

/**
 * Entry-path sanity bound for auto-kill: only processes whose reported entry
 * looks like a pd-console server are ever terminated. Dev-mode (tsx
 * src/server/index.ts under packages/pd-console) and installed/legacy
 * layouts (…/console/dist/server.js) both match; a foreign local service
 * that happens to mimic the instance JSON shape does not.
 */
const CONSOLE_SERVER_ENTRY_PATTERN = /(?:pd-console[\\/]|[\\/]console[\\/]dist[\\/]server\.js$)/i;

/**
 * The reported entry is a self-reported string from loopback JSON — before it
 * is passed to fs calls it must be a local absolute path. A UNC or scheme
 * path (`\\host\share`, `//host/share`, `file://…`) would let a local service
 * trigger outbound SMB access and implicit network authentication on Windows
 * (CWE-73); a relative path is unverifiable and equally refused.
 */
function isLocalAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || (p.startsWith('/') && !p.startsWith('//'));
}

export function classifyStaleConsoleInstance(
  instance: ConsoleInstanceInfo | undefined,
  ownPid: number = process.pid,
): StaleConsoleVerdict | null {
  if (instance === undefined) return null;
  const { pid } = instance;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === ownPid) return null;
  const entry = typeof instance.serverEntry === 'string' && instance.serverEntry.length > 0
    ? instance.serverEntry
    : null;
  if (entry === null || !CONSOLE_SERVER_ENTRY_PATTERN.test(entry) || !isLocalAbsolutePath(entry)) return null;
  if (!fs.existsSync(entry)) {
    return { kind: 'orphaned_entry_removed', pid, serverEntry: entry };
  }
  if (instance.webIndexExists === false) {
    return { kind: 'web_bundle_missing', pid, serverEntry: entry };
  }
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * PowerShell 5.1 emits OEM-codepage output by default (cp936 on zh-CN hosts),
 * which would mangle non-ASCII install paths before comparison. Follow the
 * uninstaller's convention (create-principles-disciple/src/uninstaller.ts):
 * pin the pipeline to UTF-8 and pass the script via -EncodedCommand
 * (UTF-16LE base64) so embedded quotes survive argv handling.
 */
function runEncodedPowerShell(scriptBody: string): Promise<string | null> {
  const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${scriptBody}`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    childProcess.execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout: 5000, encoding: 'utf8', windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

/**
 * Tokenize a concatenated command-line string the way Windows / `ps` hand it
 * to us — quoted segments keep their inner spaces, everything else splits on
 * whitespace. Only used where raw argv is unavailable (win32 CIM, macOS ps).
 */
export function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  for (const m of commandLine.matchAll(/"([^"]+)"|'([^']+)'/g)) tokens.push(m[1] ?? m[2] ?? '');
  for (const t of commandLine.replace(/"[^"]*"|'[^']*'/g, ' ').split(/\s+/)) {
    if (t.length > 0) tokens.push(t);
  }
  return tokens;
}

export interface ProcessIdentity {
  /** Raw argv elements when the OS preserves boundaries, else tokenized. */
  argv: string[];
  /** Live process cwd — lets a relative entry arg be resolved to an absolute
   * path instead of trusted as a loose suffix. null when the OS cannot tell us. */
  cwd: string | null;
}

/**
 * Read the live argv + cwd of a process we might evict. The `instance` block
 * is self-reported over loopback HTTP — before signaling `pid` we must prove
 * it is the console process it claims to be, not an arbitrary victim pid a
 * crafted responder named (verifyNonce covers installer children; this covers
 * every other leftover). Linux reads `/proc/<pid>/cmdline` (NUL-separated, so
 * spaces in install paths keep their argument boundaries) and
 * `/proc/<pid>/cwd`; win32/macOS fall back to a tokenized command line.
 * Returns null when identity cannot be obtained — callers must treat that as
 * unverified and refuse to kill.
 */
/**
 * procfs appends ' (deleted)' to a readlink result when the directory itself
 * was deleted. Strip it only after confirming the stripped path is genuinely
 * gone — a directory really named '<x> (deleted)' must keep its name.
 */
export function sanitizeProcCwd(cwd: string): string {
  const DELETED_SUFFIX = ' (deleted)';
  if (!cwd.endsWith(DELETED_SUFFIX)) return cwd;
  const candidate = cwd.slice(0, -DELETED_SUFFIX.length);
  return fs.existsSync(candidate) ? cwd : candidate;
}

async function getProcessIdentity(pid: number): Promise<ProcessIdentity | null> {
  if (Object.hasOwn(globalThis, '__mockGetProcessIdentity')) {
    const mock = Reflect.get(globalThis, '__mockGetProcessIdentity') as (
      p: number
    ) => Promise<ProcessIdentity | null>;
    return mock(pid);
  }
  if (process.platform === 'win32') {
    const out = await runEncodedPowerShell(
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    );
    if (out === null) return null;
    const trimmed = out.trim();
    return trimmed.length > 0 ? { argv: tokenizeCommandLine(trimmed), cwd: null } : null;
  }
  if (process.platform === 'linux') {
    try {
      const raw = await fs.promises.readFile(`/proc/${pid}/cmdline`);
      const argv = raw.toString('utf8').split('\0').filter((s) => s.length > 0);
      if (argv.length === 0) return null;
      const cwd = await fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => null);
      return { argv, cwd: cwd === null ? null : sanitizeProcCwd(cwd) };
    } catch {
      return null;
    }
  }
  // Other POSIX (macOS): `ps` joins argv into one string and can replace
  // non-ASCII bytes with '?' under LC_ALL=C — best effort, boundaries lost.
  return new Promise((resolve) => {
    childProcess.execFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(null); return; }
      const out = stdout.trim();
      resolve(out.length > 0 ? { argv: tokenizeCommandLine(out), cwd: null } : null);
    });
  });
}

/**
 * Does the socket's local address answer connections aimed at `host`?
 * The same PORT can be bound on several addresses (127.0.0.1, ::1, another
 * loopback alias, wildcards) by different processes — matching only the port
 * would let a responder donate a victim listening on a neighbouring address.
 */
export function socketAddrAnswersHost(addr: string, host: string): boolean {
  const a = addr.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.+$/, '');
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (a === h) return true;
  if (h === 'localhost') return a === '127.0.0.1' || a === '::1';
  // Wildcards: '0.0.0.0' is IPv4-only; '::' is IPv6 wildcard and — under the
  // default dual-stack binding node uses — also answers IPv4 probes.
  if (a === '0.0.0.0' || a === '*') return !h.includes(':');
  if (a === '::' || a === '0:0:0:0:0:0:0:0' || a === '::ffff:0.0.0.0') return true;
  return false;
}

/** Parse `ss -ltnpH 'sport = :PORT'` output → pids whose listener answers `host`. */
export function parseSsListenOwners(ssOut: string, port: number, host: string): number[] {
  const pids: number[] = [];
  for (const line of ssOut.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    // LISTEN <RecvQ> <SendQ> <LocalAddr:Port> <PeerAddr:Port> users:(...)
    const [, , , local] = fields;
    if (fields.length < 6 || fields[0] !== 'LISTEN' || local === undefined) continue;
    const sep = local.lastIndexOf(':');
    if (sep < 0 || Number(local.slice(sep + 1)) !== port) continue;
    if (!socketAddrAnswersHost(local.slice(0, sep), host)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) pids.push(Number(m[1]));
  }
  return [...new Set(pids)];
}

/** Parse `lsof -nP -iTCP:PORT -sTCP:LISTEN` output → pids whose listener answers `host`. */
export function parseLsofListenOwners(lsofOut: string, port: number, host: string): number[] {
  const pids: number[] = [];
  for (const line of lsofOut.split(/\r?\n/)) {
    const m = /^\S+\s+(\d+)\s+.*?\sTCP\s+(\S+):(\d+)\s+\(LISTEN\)\s*$/.exec(line);
    if (!m || m[1] === undefined || m[2] === undefined) continue;
    if (Number(m[3]) !== port) continue;
    if (!socketAddrAnswersHost(m[2], host)) continue;
    pids.push(Number(m[1]));
  }
  return [...new Set(pids)];
}

/** Parse `Get-NetTCPConnection | Select LocalAddress,OwningProcess | ConvertTo-Csv` output. */
export function parseNetTcpOwners(csvOut: string, host: string): number[] {
  const pids: number[] = [];
  for (const line of csvOut.split(/\r?\n/)) {
    const m = /^"([^"]*)","?(\d+)"?\s*$/.exec(line) ?? /^([^,"]+),(\d+)\s*$/.exec(line);
    if (!m || m[1] === undefined || m[2] === undefined) continue;
    if (!socketAddrAnswersHost(m[1], host)) continue;
    pids.push(Number(m[2]));
  }
  return [...new Set(pids)];
}

/**
 * Pids owning a LISTEN socket that answers on `host:port`. Verification, not
 * convenience: the reported pid must own the socket it answered on — matching
 * only the port would let a responder donate a victim bound on a different
 * local address of the same port (CWE-863). null = the OS did not tell us
 * (tool missing/failed) — refuse to kill.
 */
async function getListenPortOwnerPids(port: number, host: string): Promise<number[] | null> {
  if (Object.hasOwn(globalThis, '__mockGetListenPortOwnerPids')) {
    const mock = Reflect.get(globalThis, '__mockGetListenPortOwnerPids') as (
      p: number, h: string
    ) => Promise<number[] | null>;
    return mock(port, host);
  }
  if (process.platform === 'win32') {
    const out = await runEncodedPowerShell(
      `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,OwningProcess | ConvertTo-Csv -NoTypeInformation`,
    );
    if (out === null) return null;
    return parseNetTcpOwners(out, host);
  }
  const runQuery = (cmd: string, args: string[]): Promise<string | null> => new Promise((resolve) => {
    childProcess.execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout));
  });
  const ssOut = await runQuery('ss', ['-ltnpH', `sport = :${port}`]);
  if (ssOut !== null) {
    const pids = parseSsListenOwners(ssOut, port, host);
    if (pids.length > 0) return pids;
    // ss ran but showed no owners for this address — port free or owned by
    // another user; fall through to lsof before deciding "unverifiable".
  }
  const lsofOut = await runQuery('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']);
  if (lsofOut !== null) {
    return parseLsofListenOwners(lsofOut, port, host);
  }
  return null;
}

const normalizeEntryPath = (s: string): string => {
  let p = s.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');
  p = p.normalize('NFC');
  // Case-fold only when the path is Windows-shaped (drive letter; UNC entries
  // never reach matching — the classifier refuses them before existence
  // checks). POSIX filesystems are case-sensitive.
  if (/^[a-z]:\//i.test(p)) p = p.toLowerCase();
  return p;
};

/**
 * Does the live argv prove `pid` actually runs `serverEntry`?
 * A path-bearing argv element must EQUAL the reported entry after
 * normalization. `npm run dev`-style launches keep a RELATIVE script arg
 * (`src/server/index.ts`) while health reports the absolute argv[1] — when
 * the process cwd is known (Linux `/proc/<pid>/cwd`) the arg is resolved to
 * an absolute path and compared exactly. Only when the OS cannot report the
 * cwd do we fall back to accepting the arg as a strict suffix path of the
 * entry — never a bare basename, and always alongside socket ownership.
 */
export function argvMatchesServerEntry(argv: string[], serverEntry: string, cwd: string | null): boolean {
  const nse = normalizeEntryPath(serverEntry);
  const normCwd = cwd === null ? null : normalizeEntryPath(cwd);
  for (const raw of argv) {
    const stripped = raw.replace(/^["']|["']$/g, '');
    const tok = normalizeEntryPath(stripped);
    if (!tok.includes('/')) continue;
    const isAbsolute = tok.startsWith('/') || /^[a-z]:\//i.test(tok);
    if (isAbsolute) {
      if (tok === nse) return true;
      continue;
    }
    if (normCwd !== null) {
      if (path.posix.resolve(normCwd, tok) === nse) return true;
      continue;
    }
    if (nse.endsWith(`/${tok}`)) return true;
  }
  return false;
}

/**
 * Terminate a stale console process and wait for its port to free up.
 * Fails closed: no signal is sent unless BOTH the live argv proves the pid
 * runs the reported entry AND that pid owns the listen socket answering on
 * the probed host:port — self-reported instance JSON alone is never enough
 * to kill on, and a victim bound on a different local address of the same
 * port does not qualify. Returns true only when the port accepts no further
 * connections.
 */
async function evictStaleConsole(host: string, port: number, stale: StaleConsoleVerdict): Promise<boolean> {
  if (!(await isPortInUse(host, port, 300))) return true;
  const [identity, ownerPids] = await Promise.all([
    getProcessIdentity(stale.pid),
    getListenPortOwnerPids(port, host),
  ]);
  if (identity === null || !argvMatchesServerEntry(identity.argv, stale.serverEntry, identity.cwd)) {
    return false;
  }
  if (ownerPids === null || !ownerPids.includes(stale.pid)) {
    return false;
  }
  const waitFree = async (budgetMs: number): Promise<boolean> => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      if (!(await isPortInUse(host, port, 300))) return true;
      await sleep(150);
    }
    return !(await isPortInUse(host, port, 300));
  };
  try { process.kill(stale.pid, 'SIGTERM'); } catch { /* already gone or no handle — still wait for the port */ }
  if (await waitFree(3000)) return true;
  try { process.kill(stale.pid, 'SIGKILL'); } catch { /* same reasoning as above */ }
  return waitFree(2000);
}

// ─── Main launcher orchestrator ──────────────────────────────────────────────

/**
 * Orchestrates the seed-friendly Console launch:
 *   1. Validate the host is loopback (refuse otherwise)
 *   2. If a healthy console is already running on the preferred port, reuse it
 *   3. Otherwise find the next available port starting at the preferred one
 *
 * NOTE: This function does NOT spawn the server. The caller (CLI command) is
 * responsible for actually launching the child process; the result returned
 * here tells the caller which port to bind to and whether the existing port
 * already serves a console. Side effect: when the process answering on the
 * preferred port proves itself a stale PD console (deployment gone/broken)
 * whose live command line confirms the reported entry, this function
 * terminates that process so the port can be rebound — the verdict is
 * reported via `replacedStale`, never silently.
 */
export interface OrchestratorResult {
  status: ConsoleStatus;
  url: string;
  port: number;
  host: string;
  reused: boolean;
  reason?: string;
  nextAction?: string;
  /**
   * Set when a stale console process was evicted from the chosen port before
   * the 'started' verdict — the caller should surface this to the user.
   */
  replacedStale?: StaleConsoleVerdict;
}

export interface OrchestratorInput {
  workspaceDir: string;
  preferredPort?: number;
  host?: string;
}

/**
 * Comparison-only workspace path identity check (incident 2026-12-15). This
 * never feeds a filesystem operation — the console's own binding is the
 * authority; this function only answers "is the console answering on this
 * port the console FOR THE WORKSPACE THE CALLER ASKED ABOUT". Separator and
 * drive-letter-case spellings differ without the identity differing.
 */
export function workspacesMatch(reported: string, requested: string): boolean {
  const simplify = (p: string): string => {
    const forward = p.replace(/\\/g, '/');
    const noTrailing = forward.replace(/\/+$/, '');
    return process.platform === 'win32' ? noTrailing.toLowerCase() : noTrailing;
  };
  const a = simplify(reported);
  const b = simplify(requested);
  return a.length > 0 && a === b;
}

/** How the caller gets a port to bind: where, and what stood in the way. */
export interface PortChoice {
  readonly port: number;
  /** Set when a provably-broken PD console was evicted from the preferred port. */
  readonly replacedStale?: StaleConsoleVerdict;
  /** What kept the preferred port from being used, if anything. */
  readonly note?: string;
  /** Operator guidance when the holder resisted termination. */
  readonly nextAction?: string;
}

export type PortChoiceResult =
  | ({ readonly ok: true } & PortChoice)
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

export interface ConsolePortContext {
  readonly health?: ConsoleHealthProbeResult;
  readonly blockerNote?: string;
  /** The probes to ask; the real ones unless a test injects them. */
  readonly io?: PortProbeDeps;
}

/**
 * The port a fresh console should bind — the ONE port-selection mechanism
 * both scopes use. A provably broken PD console on the preferred port (its
 * entry file is gone or its web bundle is missing) is evicted exactly as
 * before; anything else that holds the port is left running and named, and
 * the next free port in the fallback window is used instead. `health` may be
 * a probe the caller already made, so no port is asked twice.
 */
export async function chooseConsolePort(
  host: string,
  preferredPort: number,
  context: ConsolePortContext = {},
): Promise<PortChoiceResult> {
  const io = context.io ?? defaultPortProbeDeps;
  let staleHolder: StaleConsoleVerdict | null = null;
  const blockers: string[] = [];
  const health = context.health ?? await io.probeConsoleHealth({ host, port: preferredPort });
  if (health.healthy) {
    const stale = classifyStaleConsoleInstance(health.instance);
    if (stale !== null) {
      // Stale PD console: provably broken deployment — it can only ever serve
      // 404s, so evict it and let the caller bind a healthy console here.
      if (await evictStaleConsole(host, preferredPort, stale)) {
        return {
          ok: true, port: preferredPort, replacedStale: stale,
          note: `replaced stale console process pid ${stale.pid} (${stale.kind})`,
        };
      }
      // Eviction failed (identity unverifiable or port refused to free) — the
      // holder must still be named in the outcome.
      staleHolder = stale;
      blockers.push(`stale console process pid ${stale.pid} (${stale.kind}) holds port ${preferredPort} and resisted automatic termination`);
    }
  }
  if (context.blockerNote !== undefined) blockers.push(context.blockerNote);
  const blockerNote = blockers.length > 0 ? blockers.join('; ') : null;
  const holderNextAction = staleHolder !== null
    ? `Stop the stale console manually (kill pid ${staleHolder.pid}) to reclaim port ${preferredPort}.`
    : null;

  if (await io.isPortInUse(host, preferredPort)) {
    const freePort = await scanForFreePort(io, { host, from: preferredPort + 1, limit: PORT_FALLBACK_LIMIT - 1 });
    if (freePort === null) {
      return {
        ok: false,
        reason: blockerNote !== null
          ? `${blockerNote}; no available port in ${preferredPort + 1}..${preferredPort + PORT_FALLBACK_LIMIT}`
          : `No available port in ${preferredPort + 1}..${preferredPort + PORT_FALLBACK_LIMIT}`,
        nextAction: staleHolder !== null
          ? `Stop the stale console manually (kill pid ${staleHolder.pid}) or free a port in the fallback range.`
          : `Stop the process holding port ${preferredPort} (e.g., another Console instance), or free a port in the fallback range.`,
      };
    }
    return {
      ok: true,
      port: freePort,
      note: blockerNote !== null
        ? `${blockerNote}; using ${freePort} instead`
        : `Preferred port ${preferredPort} was busy; using ${freePort} instead`,
      ...(holderNextAction !== null ? { nextAction: holderNextAction } : {}),
    };
  }

  // Preferred port is free → bind there.
  return { ok: true, port: preferredPort };
}

const startedFromPortChoice = (host: string, choice: PortChoice): OrchestratorResult => ({
  status: 'started',
  url: buildConsoleUrl(host, choice.port),
  port: choice.port,
  host,
  reused: false,
  ...(choice.replacedStale !== undefined ? { replacedStale: choice.replacedStale } : {}),
  ...(choice.note !== undefined ? { reason: choice.note } : {}),
  ...(choice.nextAction !== undefined ? { nextAction: choice.nextAction } : {}),
});

export async function planConsoleLaunch(input: OrchestratorInput): Promise<OrchestratorResult> {
  if (Object.hasOwn(globalThis, '__mockPlanConsoleLaunch')) {
    const mock = Reflect.get(globalThis, '__mockPlanConsoleLaunch') as (
      i: OrchestratorInput
    ) => Promise<OrchestratorResult>;
    return mock(input);
  }
  const rawHost = input.host ?? DEFAULT_HOST;
  const host = normalizeLoopbackHost(rawHost);
  const preferredPort = input.preferredPort ?? DEFAULT_PORT;

  if (!isLoopbackHost(host)) {
    return {
      status: 'refused',
      url: '',
      port: preferredPort,
      host,
      reused: false,
      reason: `Non-loopback host refused: '${host}'. Only 127.0.0.1, ::1, and 'localhost' are allowed.`,
      nextAction: 'Use the default loopback host (do not pass --host 0.0.0.0 or any LAN address).',
    };
  }

  // Step 1: Is the healthy console on the preferred port PROVABLY bound to the
  // workspace the caller asked for? Incident 2026-12-15: the Owner's desktop
  // app silently displayed an empty codex workspace console for two months
  // because reuse triggered on port health alone. A console that reports no
  // workspaceDir (pre-fix version) or a different one must never be silently
  // reused — treat the port as occupied and bind a correct console on a
  // fallback port instead. The mismatched console is left running: it may
  // legitimately serve its own workspace.
  const health = await probeConsoleHealth({ host, port: preferredPort });
  let blockerNote: string | undefined;
  if (health.healthy && classifyStaleConsoleInstance(health.instance) === null) {
    const reportedWorkspace = health.instance?.workspaceDir;
    if (typeof reportedWorkspace === 'string' && workspacesMatch(reportedWorkspace, input.workspaceDir)) {
      return {
        status: 'reused',
        url: buildConsoleUrl(host, preferredPort),
        port: preferredPort,
        host,
        reused: true,
      };
    }
    blockerNote = typeof reportedWorkspace === 'string'
      ? `port ${preferredPort} serves a console bound to workspace '${reportedWorkspace}' — not the requested '${input.workspaceDir}' — so it cannot be reused`
      : `port ${preferredPort} serves a console that cannot prove which workspace it is bound to (pre-workspace-identity build) — it cannot be reused for '${input.workspaceDir}'`;
  }

  // Step 2: the port to bind (stale eviction, busy fallback or the preferred port).
  const choice = await chooseConsolePort(host, preferredPort, { health, blockerNote });
  if (!choice.ok) {
    return {
      status: 'failed',
      url: '',
      port: preferredPort,
      host,
      reused: false,
      reason: choice.reason,
      nextAction: choice.nextAction,
    };
  }
  return startedFromPortChoice(host, choice);
}

// ─── Aggregate entry (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0) ────────

/** What this launcher can prove about itself, to compare with a running instance. */
export interface ConsoleEntryIdentity {
  readonly installationId: string;
  readonly ownerScope: string;
  /** Version of the console package this launcher would start. */
  readonly consoleVersion: string;
}

/** One target as `/api/console/targets` publishes it: no path, addressed by opaque ref. */
export interface ConsolePublicTarget {
  readonly workspaceRef: string;
  readonly bindingRevision: string;
  readonly hostKinds: readonly string[];
  readonly name: string;
  readonly discoveryVerdict: string;
  readonly readable: boolean;
  readonly writable: boolean;
  readonly conflict: boolean;
  readonly reason: string | null;
  readonly nextAction: string | null;
}

export interface ConsolePublicCatalog {
  readonly status: 'pending' | 'ready' | 'stale' | 'unavailable';
  readonly sampledAt: string | null;
  readonly bindingRevision: string | null;
  readonly degradedReason: string | null;
  readonly nextAction: string | null;
  readonly dispatchablePrefixes: readonly string[];
  readonly targets: readonly ConsolePublicTarget[];
}

const nullableText = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const stringArray = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0) ? [...value] : null;

/**
 * Narrows a targets payload (rc-1/rc-4): every element is checked, a value of
 * the wrong shape refuses the whole catalog rather than yielding a target a
 * deep link could be built on. Returns the offending field, or the catalog.
 */
export function parseConsoleTargetsCatalog(value: unknown): { ok: true; catalog: ConsolePublicCatalog } | { ok: false; violation: string } {
  if (!isRecord(value)) return { ok: false, violation: '$' };
  const at = (field: string): { ok: false; violation: string } => ({ ok: false, violation: field });
  if (value.status !== 'pending' && value.status !== 'ready' && value.status !== 'stale' && value.status !== 'unavailable') return at('status');
  if (!Array.isArray(value.targets)) return at('targets');
  const targets: ConsolePublicTarget[] = [];
  for (const [index, row] of value.targets.entries()) {
    const field = (name: string): string => `targets[${index}].${name}`;
    if (!isRecord(row)) return at(`targets[${index}]`);
    const workspaceRef = nullableText(row.workspaceRef);
    const bindingRevision = nullableText(row.bindingRevision);
    const name = nullableText(row.name);
    const discoveryVerdict = nullableText(row.discoveryVerdict);
    const hostKinds = stringArray(row.hostKinds);
    if (workspaceRef === null) return at(field('workspaceRef'));
    if (bindingRevision === null) return at(field('bindingRevision'));
    if (name === null) return at(field('name'));
    if (discoveryVerdict === null) return at(field('discoveryVerdict'));
    if (hostKinds === null) return at(field('hostKinds'));
    for (const flag of ['readable', 'writable', 'conflict']) {
      if (typeof row[flag] !== 'boolean') return at(field(flag));
    }
    const reason = row.reason === null ? null : nullableText(row.reason);
    const nextAction = row.nextAction === null ? null : nullableText(row.nextAction);
    if (reason === null && row.reason !== null) return at(field('reason'));
    if (nextAction === null && row.nextAction !== null) return at(field('nextAction'));
    targets.push({
      workspaceRef, bindingRevision, hostKinds, name, discoveryVerdict,
      readable: row.readable === true, writable: row.writable === true, conflict: row.conflict === true,
      reason, nextAction,
    });
  }
  const dispatchablePrefixes = stringArray(value.dispatchablePrefixes);
  if (dispatchablePrefixes === null) return at('dispatchablePrefixes');
  return {
    ok: true,
    catalog: {
      status: value.status,
      sampledAt: nullableText(value.sampledAt),
      bindingRevision: nullableText(value.bindingRevision),
      degradedReason: nullableText(value.degradedReason),
      nextAction: nullableText(value.nextAction),
      dispatchablePrefixes,
      targets,
    },
  };
}

export type ConsoleTargetsReadResult =
  | {
      readonly ok: true;
      readonly catalog: ConsolePublicCatalog;
      /**
       * Whether THIS read verified the bindings. False when the re-check did
       * not go through and the last verified list was read in its place — a
       * state the caller must pass on, never pass off as a fresh answer.
       */
      readonly reverified: boolean;
    }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

/**
 * The installation's pointer to its aggregate Console (§4.0.3: the new
 * aggregate address is recorded so every later entry reuses it, whatever
 * port that entry prefers). A POINTER, never a fact: it is verified against
 * the live instance before any use, and nothing is ever served on its say-so.
 */
export interface ConsoleInstanceRecord {
  readonly installationId: string;
  readonly instanceId: string | null;
  readonly host: string;
  readonly port: number;
  readonly recordedAt: string;
}

/** Narrows a record file (rc-1/rc-4); a record of another installation is not this launcher's business. */
export function parseConsoleInstanceRecord(value: unknown, installationId: string): ConsoleInstanceRecord | null {
  if (!isRecord(value) || value.installationId !== installationId) return null;
  const { instanceId, host, port, recordedAt } = value;
  if (typeof host !== 'string' || !isLoopbackHost(host)) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof recordedAt !== 'string' || recordedAt.length === 0) return null;
  if (instanceId !== null && typeof instanceId !== 'string') return null;
  return { installationId, instanceId, host: normalizeLoopbackHost(host), port, recordedAt };
}

export function readConsoleInstanceRecord(recordPath: string, installationId: string): ConsoleInstanceRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  } catch {
    return null;
  }
  return parseConsoleInstanceRecord(parsed, installationId);
}

/** Removes a file this launcher owns the right to remove; answers the failure, if any. */
function removeFileQuietly(file: string): string | null {
  try {
    fs.rmSync(file, { force: true });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Writes the pointer atomically — a half-written record must never be read as one. */
export function writeConsoleInstanceRecord(recordPath: string, record: ConsoleInstanceRecord): void {
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  const temporary = `${recordPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record, null, 2), 'utf8');
  try {
    fs.renameSync(temporary, recordPath);
  } catch (error) {
    // The pointer that did not land is taken away again, so a failed write
    // leaves nothing beside the record but the error.
    removeFileQuietly(temporary);
    throw error;
  }
}

/** The launcher's I/O, injectable so the entry plan is tested without sockets or processes. */
export interface ConsoleEntryDeps extends PortProbeDeps {
  /** One request to a running instance's targets route; null when it did not answer usable JSON. */
  requestTargets(host: string, port: number, refresh: boolean): Promise<unknown | null>;
  /** The installation's pointer record, when one exists for the given installation. */
  readInstanceRecord?(recordPath: string, installationId: string): ConsoleInstanceRecord | null;
}

export async function requestConsoleTargets(host: string, port: number, refresh: boolean): Promise<unknown | null> {
  const TARGETS_TIMEOUT_MS = 35_000; // covers the instance's own 30s status timeout
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: refresh ? '/api/console/targets/refresh' : '/api/console/targets', method: refresh ? 'POST' : 'GET', timeout: TARGETS_TIMEOUT_MS },
      (res) => {
        let data = '';
        res.on('data', (chunk: string) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) { resolve(null); return; }
          try {
            const body: unknown = JSON.parse(data);
            resolve(isRecord(body) && body.success === true ? body.data : null);
          } catch { resolve(null); }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

const defaultEntryDeps: ConsoleEntryDeps = {
  isPortInUse,
  probeConsoleHealth,
  requestTargets: requestConsoleTargets,
  readInstanceRecord: readConsoleInstanceRecord,
};

/**
 * Reads (and first re-verifies) the target list of a running instance. The
 * refresh is the "启动后刷新并复核" of §4.1: a deep link is only ever built
 * on bindings re-checked now. When the refresh itself fails at the transport
 * level the current catalog is read instead — and returned as NOT re-verified,
 * whatever its own status says, so the caller says so.
 */
async function readTargets(host: string, port: number, deps: ConsoleEntryDeps): Promise<ConsoleTargetsReadResult> {
  const read = async (refresh: boolean): Promise<ReturnType<typeof parseConsoleTargetsCatalog> | null> => {
    const data = await deps.requestTargets(host, port, refresh);
    return data === null ? null : parseConsoleTargetsCatalog(data);
  };
  const refreshed = await read(true);
  if (refreshed !== null && refreshed.ok) return { ok: true, catalog: refreshed.catalog, reverified: true };
  const current = await read(false);
  if (current === null) {
    return { ok: false, reason: 'console_targets_unreadable', nextAction: `The Console at ${buildConsoleUrl(host, port)} did not answer its target list; retry, or run pd service status in a terminal.` };
  }
  if (current.ok) return { ok: true, catalog: current.catalog, reverified: false };
  return { ok: false, reason: `console_targets_schema_violation:${refreshed === null ? current.violation : refreshed.violation}`, nextAction: 'The Console answered its target list in a shape this launcher cannot verify; nothing is reused. Update PD so the launcher and the Console speak the same protocol.' };
}

/** Why a healthy console on a port was NOT the aggregate this launcher looks for. */
export type AggregateRejection = 'not_a_console' | 'single_scope' | 'protocol_unsupported' | 'other_installation' | 'other_owner' | 'version_mismatch';

export interface RunningAggregate {
  readonly port: number;
  readonly identity: ConsoleInstanceIdentity;
  /** Echoed for Companion builds that predate the token removal; never used for a decision. */
  readonly authenticationMode?: ConsoleAuthenticationMode;
}

export interface AggregateScan {
  readonly found: RunningAggregate | null;
  /** Every occupied port that was not reusable, and why — the evidence behind "not reused". */
  readonly rejected: readonly { readonly port: number; readonly reason: AggregateRejection; readonly detail: string }[];
}

/**
 * Is this healthy console the aggregate of THIS installation, run by THIS
 * Owner, in a protocol this launcher speaks, at the version it would start?
 * A single-workspace or pre-protocol instance is never an aggregate match:
 * it keeps its exact-workspace reuse rule and is never "upgraded" by reuse.
 */
export function judgeAggregateInstance(health: ConsoleHealthProbeResult, own: ConsoleEntryIdentity): { readonly match: true } | { readonly match: false; readonly reason: AggregateRejection; readonly detail: string } {
  if (!health.healthy) return { match: false, reason: 'not_a_console', detail: health.reason ?? 'unhealthy' };
  const { identity } = health;
  if (identity === undefined || identity.scopeMode !== 'aggregate') {
    return { match: false, reason: 'single_scope', detail: identity === undefined ? 'pre-protocol build' : 'single-workspace instance' };
  }
  if (identity.aggregationProtocolVersion !== CONSOLE_AGGREGATION_PROTOCOL_VERSION) {
    return { match: false, reason: 'protocol_unsupported', detail: `instance speaks v${identity.aggregationProtocolVersion ?? 'none'}, launcher v${CONSOLE_AGGREGATION_PROTOCOL_VERSION}` };
  }
  if (identity.installationId !== own.installationId) return { match: false, reason: 'other_installation', detail: 'another PD installation' };
  if (identity.ownerScope !== own.ownerScope) return { match: false, reason: 'other_owner', detail: 'started by another OS account' };
  if (identity.consoleVersion !== own.consoleVersion) return { match: false, reason: 'version_mismatch', detail: `running ${identity.consoleVersion ?? 'unknown'}, installed ${own.consoleVersion}` };
  return { match: true };
}

/**
 * The ports an entry looks in for its installation's aggregate: the window
 * behind this entry's preferred port AND the window behind the default one,
 * lowest first. The pointer record is what normally carries an entry to an
 * aggregate far from its preferred port; when no record survives, an entry
 * preferring another port must still find the aggregate that starts by
 * default — or it would start a second one.
 */
export function aggregateScanPorts(preferredPort: number): number[] {
  const ports = new Set<number>();
  for (const base of new Set([DEFAULT_PORT, preferredPort])) {
    for (let offset = 0; offset < PORT_FALLBACK_LIMIT; offset += 1) {
      const port = base + offset;
      if (port <= 65535) ports.add(port);
    }
  }
  return [...ports].sort((left, right) => left - right);
}

/**
 * Looks for the running aggregate of this installation across the port
 * window — the same window `pd health` scans. The lowest matching port wins,
 * so the answer is the same whichever entry asks and in whatever order.
 */
export async function findRunningAggregate(
  host: string,
  own: ConsoleEntryIdentity,
  options: { readonly preferredPort: number; readonly deps?: ConsoleEntryDeps },
): Promise<AggregateScan> {
  const deps = options.deps ?? defaultEntryDeps;
  const rejected: { port: number; reason: AggregateRejection; detail: string }[] = [];
  for (const port of aggregateScanPorts(options.preferredPort)) {
    if (!(await deps.isPortInUse(host, port, 300))) continue;
    const health = await deps.probeConsoleHealth({ host, port, timeoutMs: 1500 });
    const verdict = judgeAggregateInstance(health, own);
    const { identity } = health;
    if (verdict.match && identity !== undefined) {
      return { found: { port, identity, ...(health.authenticationMode !== undefined ? { authenticationMode: health.authenticationMode } : {}) }, rejected };
    }
    if (!verdict.match) {
      rejected.push({ port, reason: verdict.reason, detail: verdict.detail });
    }
  }
  return { found: null, rejected };
}

/**
 * The aggregate the pointer record names, if an instance is really there and
 * really this installation's. Returns null for no record, a record of
 * another installation, or one whose instance no longer answers.
 */
export async function findRecordedAggregate(recordPath: string, own: ConsoleEntryIdentity, deps: ConsoleEntryDeps): Promise<RunningAggregate | null> {
  const record = deps.readInstanceRecord?.(recordPath, own.installationId) ?? null;
  if (record === null) return null;
  const health = await deps.probeConsoleHealth({ host: record.host, port: record.port, timeoutMs: 1500 });
  const verdict = judgeAggregateInstance(health, own);
  const { identity } = health;
  if (!verdict.match || identity === undefined) return null;
  return { port: record.port, identity, ...(health.authenticationMode !== undefined ? { authenticationMode: health.authenticationMode } : {}) };
}

export interface ConsoleEntryInput {
  readonly own: ConsoleEntryIdentity;
  /** The workspace the entry was opened from, or null for the installation as a whole. */
  readonly workspaceDir: string | null;
  readonly preferredPort?: number;
  readonly host?: string;
  /** The installation's pointer record, consulted before the port window is scanned. */
  readonly recordPath?: string;
}

export type ConsoleEntryPlan =
  | {
    readonly status: 'reused';
    /** The instance's base address — what a caller stores; never carries a hash or a query. */
    readonly url: string;
    readonly port: number;
    readonly host: string;
    /** What to open: the base address, or the same with the explicit target addressed. */
    readonly pageUrl: string;
    readonly target: ConsolePublicTarget | null;
    readonly catalog: ConsolePublicCatalog;
    /** Echoed for Companion builds that predate the token removal; never used for a decision. */
    readonly authenticationMode?: ConsoleAuthenticationMode;
    /** The live instance, for the pointer record the caller writes after a successful launch. */
    readonly instanceId: string | null;
    readonly note?: string;
  }
  | {
    readonly status: 'start';
    readonly port: number;
    readonly host: string;
    readonly replacedStale?: StaleConsoleVerdict;
    readonly note?: string;
    readonly nextAction?: string;
  }
  | { readonly status: 'failed' | 'refused'; readonly reason: string; readonly nextAction: string; readonly port: number; readonly host: string };

/** The deep link of an explicit target: the base address plus the opaque ref — a query, so a host app may still append its own hash route. */
export function buildTargetPageUrl(host: string, port: number, workspaceRef: string): string {
  return `${buildConsoleUrl(host, port)}/?workspaceRef=${encodeURIComponent(workspaceRef)}`;
}

/**
 * Where the normal entry goes (§4.0.2): the running aggregate of this
 * installation if there is one — its bindings re-verified before anything is
 * addressed — otherwise a port for a new one. It never decides by port
 * health alone: installation, Owner scope, protocol, version and the actual
 * target set are each checked, and a mismatch is named rather than reused.
 */
export async function planConsoleEntry(input: ConsoleEntryInput, deps: ConsoleEntryDeps = defaultEntryDeps): Promise<ConsoleEntryPlan> {
  const host = normalizeLoopbackHost(input.host ?? DEFAULT_HOST);
  const preferredPort = input.preferredPort ?? DEFAULT_PORT;
  if (!isLoopbackHost(host)) {
    return {
      status: 'refused', port: preferredPort, host,
      reason: `Non-loopback host refused: '${host}'. Only 127.0.0.1, ::1, and 'localhost' are allowed.`,
      nextAction: 'Use the default loopback host (do not pass --host 0.0.0.0 or any LAN address).',
    };
  }
  // The pointer record first: the aggregate may be running far from this
  // entry's preferred port. It only says where to LOOK — the instance found
  // there is judged like any other; a dead or foreign one is ignored.
  const recorded = input.recordPath !== undefined && deps.readInstanceRecord !== undefined
    ? await findRecordedAggregate(input.recordPath, input.own, deps)
    : null;
  const scan = recorded === null ? await findRunningAggregate(host, input.own, { preferredPort, deps }) : { found: null, rejected: [] };
  const running = recorded ?? scan.found;
  if (running !== null) {
    const url = buildConsoleUrl(host, running.port);
    const targets = await readTargets(host, running.port, deps);
    if (!targets.ok) return { status: 'failed', reason: targets.reason, nextAction: targets.nextAction, port: running.port, host };
    const { catalog, reverified } = targets;
    // Everything the Owner should know about how current this list is, on the
    // success path: a stale list, a degraded instance, and a re-check that did
    // not go through are each said — the last one even when the list read
    // instead is itself a verified one (ERR-204: a fallback is never silent).
    const notes = [
      catalog.status === 'stale'
        ? `The Console's bindings could not be re-verified just now (${catalog.degradedReason ?? 'unknown reason'}); its last verified targets are shown.`
        : catalog.degradedReason !== null
          ? `The Console reports: ${catalog.degradedReason}`
          : null,
      reverified ? null : "The Console's bindings could not be re-checked just now (its refresh did not answer); the last verified targets are used.",
    ];
    const note = notes.filter((candidate): candidate is string => candidate !== null).join('; ');
    const common = { url, port: running.port, host, catalog, instanceId: running.identity.instanceId, ...(note.length > 0 ? { note } : {}), ...(running.authenticationMode !== undefined ? { authenticationMode: running.authenticationMode } : {}) };
    if (input.workspaceDir === null) {
      return { status: 'reused', ...common, pageUrl: url, target: null };
    }
    if (catalog.status === 'unavailable' || catalog.status === 'pending') {
      return {
        status: 'failed', port: running.port, host,
        reason: 'console_targets_unverified',
        nextAction: `The Console at ${url} could not verify its workspace targets (${catalog.degradedReason ?? catalog.status}); retry once it has, and open it to see the state of each workspace.`,
      };
    }
    const ref = deriveWorkspaceRefOfDirectory(input.workspaceDir);
    const target = catalog.targets.find((candidate) => candidate.workspaceRef === ref);
    if (target === undefined) {
      return {
        status: 'failed', port: running.port, host,
        reason: 'console_target_unknown',
        nextAction: `'${input.workspaceDir}' is not a workspace this installation bound to a host, so the aggregate Console cannot open it. Open ${url} to see the workspaces it serves, or manage this directory on its own with: pd console open --scope single --workspace <dir>`,
      };
    }
    if (!target.readable) {
      return {
        status: 'failed', port: running.port, host,
        reason: target.conflict ? 'console_target_conflict' : 'console_target_unreadable',
        nextAction: target.nextAction ?? `The workspace '${target.name}' is ${target.discoveryVerdict} in the host discovery${target.reason !== null ? ` (${target.reason})` : ''}; fix the binding, then open ${url} and refresh.`,
      };
    }
    return { status: 'reused', ...common, pageUrl: buildTargetPageUrl(host, running.port, target.workspaceRef), target };
  }
  // The console worth naming is the one on the port this entry asked for; one
  // further down the window (another installation's console on the default
  // port, say) is named only when the preferred port was free of it.
  const blocker = scan.rejected.find((row) => row.port === preferredPort) ?? scan.rejected[0];
  const choice = await chooseConsolePort(host, preferredPort, {
    ...(blocker !== undefined ? { blockerNote: `port ${blocker.port} is held by another Console (${blocker.reason}: ${blocker.detail}); it is left running` } : {}),
    io: deps,
  });
  if (!choice.ok) return { status: 'failed', reason: choice.reason, nextAction: choice.nextAction, port: preferredPort, host };
  return {
    status: 'start', port: choice.port, host,
    ...(choice.replacedStale !== undefined ? { replacedStale: choice.replacedStale } : {}),
    ...(choice.note !== undefined ? { note: choice.note } : {}),
    ...(choice.nextAction !== undefined ? { nextAction: choice.nextAction } : {}),
  };
}

/**
 * The refusal a Console server states when it will not start, in the one line
 * it prints for this purpose:
 *
 *   [pd-console] Refusing to start: <reason> | next: <what to do instead>
 *
 * Read from the tail of the server's stderr, so the launcher relays the
 * server's reason and next step instead of a bare exit code — the failure
 * that used to reach the Companion as `console_exited_with_code_1` with
 * nothing to act on. Anything that does not match is not a stated refusal.
 */
const CONSOLE_REFUSAL_LINE = /\[pd-console\] Refusing to start: ([a-z0-9_.:-]+) \| next: (.+)/;

export function readConsoleRefusal(stderrTail: string): { readonly reason: string; readonly nextAction: string } | null {
  const matches = [...stderrTail.matchAll(new RegExp(CONSOLE_REFUSAL_LINE.source, 'g'))];
  const last = matches[matches.length - 1];
  if (last === undefined) return null;
  return { reason: last[1] ?? '', nextAction: (last[2] ?? '').trim() };
}

/**
 * Confirms that the instance which answered after a fresh start is the one
 * this launcher meant to start: same installation, aggregate scope. A
 * different responder means another process took the port first — it is not
 * "our" console and must not be reported as started.
 */
export function judgeStartedInstance(health: ConsoleHealthProbeResult, own: ConsoleEntryIdentity): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly nextAction: string } {
  if (!health.healthy) return { ok: false, reason: 'console_not_ready', nextAction: 'The Console did not answer its health check; retry.' };
  const { identity } = health;
  if (identity === undefined || identity.scopeMode !== 'aggregate' || identity.installationId !== own.installationId) {
    return { ok: false, reason: 'console_identity_mismatch', nextAction: 'Another process answered on the port the new Console was to bind; it was not reported as started. Retry.' };
  }
  return { ok: true };
}

/**
 * Reads a just-started instance's target list, waiting (bounded) for its
 * first sample: the instance samples at startup, so `pending` here only
 * means "not yet" — until the budget runs out, which is reported as such.
 */
export async function waitForConsoleTargets(
  host: string,
  port: number,
  options: { attempts?: number; intervalMs?: number; deps?: ConsoleEntryDeps } = {},
): Promise<ConsoleTargetsReadResult> {
  const attempts = options.attempts ?? 20;
  const intervalMs = options.intervalMs ?? 300;
  const deps = options.deps ?? defaultEntryDeps;
  let last: ConsoleTargetsReadResult = { ok: false, reason: 'console_targets_unreadable', nextAction: 'The Console did not answer its target list; retry.' };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const data = await deps.requestTargets(host, port, false);
    const parsed = data === null ? null : parseConsoleTargetsCatalog(data);
    if (parsed !== null && parsed.ok) {
      last = { ok: true, catalog: parsed.catalog, reverified: true };
      if (parsed.catalog.status !== 'pending') return last;
    } else if (parsed !== null && !parsed.ok) {
      last = { ok: false, reason: `console_targets_schema_violation:${parsed.violation}`, nextAction: 'The Console answered its target list in a shape this launcher cannot verify. Update PD so the launcher and the Console speak the same protocol.' };
    }
    if (attempt < attempts - 1) await sleep(intervalMs);
  }
  return last;
}

// ─── Per-installation launch lock (§4.0.3) ───────────────────────────────────

export interface ConsoleLaunchLockOptions {
  readonly lockPath: string;
  /** How long to wait for a launcher that holds the lock, in ms. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  /** A lock older than this whose holder cannot be proven alive is stale. */
  readonly staleMs?: number;
  readonly pid?: number;
  readonly isAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export type ConsoleLaunchLock =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

/** The errno code a failed system call carried, read without assuming the error's shape. */
function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another account — alive.
    return errnoCode(error) === 'EPERM';
  }
}

/** The lock files THIS process holds. Memory, not a file: it answers "is the holder named there us, right now?". */
const locksHeldByThisProcess = new Set<string>();

/**
 * One aggregate start per installation at a time. Two entries opened at the
 * same moment would otherwise both find no running aggregate and both start
 * one. The lock is a file created exclusively under the PD home; it is held
 * only from "nothing is running" through "the new instance answered", and
 * released right after. A lock whose holder is provably gone is taken over;
 * one whose holder is alive is waited for (bounded) — after which the caller
 * looks again for the aggregate that launcher started.
 */
export async function acquireConsoleLaunchLock(options: ConsoleLaunchLockOptions): Promise<ConsoleLaunchLock> {
  const waitMs = options.waitMs ?? 20_000;
  const pollMs = options.pollMs ?? 150;
  const staleMs = options.staleMs ?? 60_000;
  const isAlive = options.isAlive ?? defaultIsAlive;
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const deadline = now() + waitMs;
  // Why a stale lock could not be taken over, when one could not; said at the deadline.
  let takeoverFailure: string | null = null;

  const readHolder = (): { pid: number; startedAt: number } | null => {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(options.lockPath, 'utf8'));
      if (!isRecord(parsed) || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || typeof parsed.startedAt !== 'number') return null;
      return { pid: parsed.pid, startedAt: parsed.startedAt };
    } catch {
      return null;
    }
  };

  const lockAgeMs = (): number | null => {
    try {
      return Math.max(0, now() - fs.statSync(options.lockPath).mtimeMs);
    } catch {
      return null;
    }
  };

  for (;;) {
    try {
      fs.mkdirSync(path.dirname(options.lockPath), { recursive: true });
      const fd = fs.openSync(options.lockPath, 'wx');
      let written = false;
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid, startedAt: now(), kind: 'console-launch' }));
        written = true;
      } finally {
        fs.closeSync(fd);
        // A lock this launcher created but could not finish is no lock anyone
        // can judge: taken away here, or every later entry would wait on it.
        if (!written) removeFileQuietly(options.lockPath);
      }
      let released = false;
      locksHeldByThisProcess.add(options.lockPath);
      return {
        ok: true,
        release: () => {
          if (released) return;
          released = true;
          locksHeldByThisProcess.delete(options.lockPath);
          // Only the file THIS launcher wrote is removed: a takeover in
          // between must not delete the next holder's lock.
          if (readHolder()?.pid === pid) fs.rmSync(options.lockPath, { force: true });
        },
      };
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, reason: `console_launch_lock_unwritable:${message.slice(0, 120)}`, nextAction: 'Check that the PD home directory is writable, then retry.' };
      }
    }
    // Someone holds it. A holder that is provably gone is a crashed launcher:
    // take the lock over at once. A lock naming THIS pid is alive only while
    // this process really holds it — otherwise it is a dead launcher whose pid
    // we happen to have inherited. A lock nobody can read is taken over only
    // once it is old — a young one may be a live launcher that has not
    // finished writing it. Anything alive or young is waited for.
    const holder = readHolder();
    const holderAlive = holder !== null && (holder.pid === pid ? locksHeldByThisProcess.has(options.lockPath) : isAlive(holder.pid));
    const provablyGone = holder !== null && !holderAlive;
    const ageMs = lockAgeMs();
    const oldAndUnreadable = holder === null && ageMs !== null && ageMs > staleMs;
    if (provablyGone || oldAndUnreadable) {
      // Retry at once only once the stale lock is really gone. One that cannot
      // be removed is waited for like any other, and the wait says why — so
      // this loop always ends.
      takeoverFailure = removeFileQuietly(options.lockPath);
      if (takeoverFailure === null) continue;
    }
    if (now() >= deadline) {
      if (holderAlive) {
        return {
          ok: false,
          reason: 'console_launch_in_progress',
          nextAction: `Another launch of this installation's Console is still starting (pid ${holder?.pid}); it did not finish in ${Math.round(waitMs / 1000)}s. Retry, or remove ${options.lockPath} if no Console is starting.`,
        };
      }
      return {
        ok: false,
        reason: 'console_launch_lock_stuck',
        nextAction: takeoverFailure === null
          ? `A Console launch lock at ${options.lockPath} is too recent to judge and names no verifiable holder; it was not taken over. Retry shortly, or remove the file manually if no Console is starting.`
          : `The stale Console launch lock at ${options.lockPath} could not be removed (${takeoverFailure.slice(0, 160)}). Remove it manually if no Console is starting, then retry.`,
      };
    }
    await sleep(pollMs);
  }
}
