import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, type ChildProcess } from 'child_process';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import {
  consoleInstanceRecordPath,
  consoleLaunchLockPath,
  deriveInstallationId,
  deriveWorkspaceRefOfDirectory,
  getConsoleServerEntry,
  getConsoleWebIndex,
  getInstallLayoutPaths,
  processOwnerScope,
  resolveInstallLayout,
  resolvePdHome,
  type InstallLayoutMode,
  type PdHomeResolution,
  type PdHomeSuccess,
} from '@principles/install-layout';
import {
  acquireConsoleLaunchLock,
  buildConsoleUrl,
  buildTargetPageUrl,
  isLoopbackHost,
  judgeStartedInstance,
  normalizeLoopbackHost,
  openBrowser,
  planConsoleEntry,
  planConsoleLaunch,
  probeConsoleHealth,
  readConsoleRefusal,
  waitForConsoleTargets,
  writeConsoleInstanceRecord,
  type ConsoleEntryIdentity,
  type ConsoleEntryInput,
  type ConsoleLaunchLock,
  type ConsoleLaunchResult,
  type ConsolePublicTarget,
  type ConsoleScope,
  type OrchestratorResult,
} from '../services/console-launcher.js';

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/**
 * How long a freshly started Console has to answer its health check. The
 * one-workspace instance only opens its workspace. An aggregate instance
 * verifies the installation's workspaces BEFORE it listens — one
 * `pd service status`, which the instance itself caps at 30s — so it gets a
 * longer budget, kept inside the Companion's own 30s result wait: a slow
 * verification is then reported here with its own reason, instead of ending
 * as a Companion timeout that carries none.
 */
const READY_TIMEOUT_MS = 15_000;
const AGGREGATE_READY_TIMEOUT_MS = 24_000;

interface ConsoleOpenOptions {
  workspace?: string;
  port?: string;
  host?: string;
  json?: boolean;
  /** Skip browser opening even in non-JSON mode. */
  noBrowser?: boolean;
  /**
   * `single`: this one workspace, with the exact-match reuse rule. `aggregate`:
   * every governance workspace of the installation, addressed by target (the
   * default of a normal install; an isolated/experiment home defaults to single).
   */
  scope?: string;
}

// ─── Backward-compatible top-level launcher (pd console) ─────────────────────

interface ConsoleOptions {
  workspace?: string;
  port?: string;
  json?: boolean;
}

function getConsoleDir(): { dir: string; mode: InstallLayoutMode } | null {
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  if (!homeDir) return null;
  const paths = getInstallLayoutPaths(homeDir);
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8')) as unknown;
  } catch {
    manifest = undefined;
  }
  const resolved = resolveInstallLayout({
    homeDir,
    manifest,
    canonicalRuntimeExists: fs.existsSync(paths.runtimeDir),
    legacyExtensionExists: fs.existsSync(paths.openClawExtensionDir),
  });
  if (resolved.mode === 'missing') return null;
  const dir = resolved.mode === 'canonical' ? paths.consoleDir : path.join(paths.openClawExtensionDir, 'console');
  return { dir, mode: resolved.mode };
}

/**
 * Verify the console server's runtime dependency slots are resolvable.
 *
 * The console's dist statically imports `@principles/core/runtime` and
 * `@principles/host-runtime`, and reads plugin governance exports from
 * `principles-disciple`. Each slot must be a real package (package.json present
 * AND dist/index.js present) — a dangling junction or an empty shell (package.json
 * without dist) makes the server crash with ERR_MODULE_NOT_FOUND at startup.
 *
 * Returns a human-readable description of the first broken slot, or undefined
 * when everything is resolvable.
 */
export function checkConsoleRuntimeDependencies(consoleDir: string): string | undefined {
  // These are the exact entry files the console server resolves at startup,
  // derived from each package's real `exports` map (not assumed dist/index.js):
  //   @principles/core/principle-tree-ledger → dist/principle-tree-ledger.js
  //   @principles/core/runtime            → dist/runtime/index.js
  //   @principles/host-runtime               → dist/index.js
  //   @principles/install-layout             → dist/index.js
  //   principles-disciple/governance-audit   → dist/governance-audit.js
  // Checking the real resolved entries (not just dist/index.js) catches broken
  // shells where package.json exists but the actual import target is missing.
  // One package can have multiple required entries (@principles/core).
  const slots: { pkg: string; entries: string[] }[] = [
    {
      pkg: '@principles/core',
      entries: [
        path.join('dist', 'principle-tree-ledger.js'),
        path.join('dist', 'runtime', 'index.js'),
      ],
    },
    { pkg: '@principles/host-runtime', entries: [path.join('dist', 'index.js')] },
    { pkg: '@principles/install-layout', entries: [path.join('dist', 'index.js')] },
    { pkg: 'principles-disciple', entries: [path.join('dist', 'governance-audit.js')] },
  ];
  for (const slot of slots) {
    const base = path.join(consoleDir, 'node_modules', slot.pkg);
    const pkgJson = path.join(base, 'package.json');
    if (!fs.existsSync(pkgJson)) {
      return `console/node_modules/${slot.pkg}/package.json is missing`;
    }
    for (const entry of slot.entries) {
      const entryFile = path.join(base, entry);
      if (!fs.existsSync(entryFile)) {
        return `console/node_modules/${slot.pkg}/${entry.replaceAll('\\', '/')} is missing (incomplete package)`;
      }
    }
  }
  return undefined;
}

export async function handleConsole(opts: ConsoleOptions = {}): Promise<void> {
  const workspaceDir = opts.workspace
    ? path.resolve(opts.workspace)
    : resolveWorkspaceDir();

  const consoleLocation = getConsoleDir();
  if (!consoleLocation) {
    const msg = 'pd-console is not installed. Run: npx create-principles-disciple to install.';
    if (opts.json) {
      console.log(JSON.stringify({ success: false, reason: msg, nextAction: 'npx create-principles-disciple' }));
    } else {
      console.error(msg);
    }
    process.exit(1);
    return;
  }

  const paths = getInstallLayoutPaths(process.env.HOME || process.env.USERPROFILE || '.');
  const serverEntry = getConsoleServerEntry(paths, consoleLocation.mode);
  if (!fs.existsSync(serverEntry)) {
    const msg = `Console server entry not found at ${serverEntry}. Re-run installer.`;
    if (opts.json) {
      console.log(JSON.stringify({ success: false, reason: msg, nextAction: 'npx create-principles-disciple' }));
    } else {
      console.error(msg);
    }
    process.exit(1);
    return;
  }

  // EP-06 regression guard (PR #1169): verify web UI bundle exists before launch.
  // Without dist/web/index.html the server returns 404 "Run npm run build:ui first".
  const webIndex = getConsoleWebIndex(paths, consoleLocation.mode);
  if (!fs.existsSync(webIndex)) {
    const msg = `Console web UI not found at ${webIndex}. The console bundle is corrupted. Re-run installer.`;
    if (opts.json) {
      console.log(JSON.stringify({ success: false, reason: msg, nextAction: 'npx create-principles-disciple' }));
    } else {
      console.error(msg);
    }
    process.exit(1);
    return;
  }

  // Runtime dependency integrity check: the console server statically imports
  // @principles/core/runtime and @principles/host-runtime, and the console
  // reads plugin governance exports from principles-disciple. When the OpenClaw
  // upgrade path refreshes the plugin bundle without re-running the PD installer
  // (2026-09: console_cli_exited_before_result), these node_modules slots can be
  // left as an empty shell (package.json without dist) or a dangling junction.
  // The server then crashes with ERR_MODULE_NOT_FOUND at startup, which the
  // Companion reports as the opaque console_cli_exited_before_result. Fail loud
  // here with the actionable repair command instead.
  const integrityError = checkConsoleRuntimeDependencies(consoleLocation.dir);
  if (integrityError) {
    const msg = `Console runtime dependency broken: ${integrityError}. Re-run installer to repair.`;
    if (opts.json) {
      console.log(JSON.stringify({ success: false, reason: msg, nextAction: 'npx create-principles-disciple' }));
    } else {
      console.error(msg);
    }
    process.exit(1);
    return;
  }

  const port = opts.port || '3100';
  const host = '127.0.0.1';
  const args = [serverEntry, '--workspace', workspaceDir, '--port', port, '--host', host];

  const child = spawn(process.execPath, args, {
    stdio: opts.json ? 'pipe' : 'inherit',
    env: { ...process.env },
    // The server may be started by a console-less parent (the installer's
    // auto-launch, the Companion): without this Windows gives it a visible
    // terminal window. With an inherited terminal (interactive use) it is a
    // no-op — the terminal window is not the child's to hide.
    windowsHide: true,
  });

  let startupConfirmed = false;

  child.on('error', (err) => {
    if (opts.json) {
      if (!startupConfirmed) {
        console.log(JSON.stringify({
          success: false,
          reason: `Console spawn failed: ${err.message}`,
          nextAction: 'Check Node.js installation and console server entry. Re-run: npx create-principles-disciple',
        }));
      }
    } else {
      console.error(`Console spawn failed: ${err.message}`);
    }
    process.exit(1);
    return;
  });

  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      if (opts.json) {
        if (!startupConfirmed) {
          console.log(JSON.stringify({
            success: false,
            reason: `Console exited with code ${code}`,
            nextAction: 'Check console logs above. Re-run: npx create-principles-disciple',
          }));
        }
      } else {
        console.error(`Console exited with code ${code}`);
      }
      process.exit(typeof code === 'number' ? code : 1);
      return;
    }
    process.exit(0);
  });

  setTimeout(() => {
    if (child.exitCode === null) {
      startupConfirmed = true;
      if (opts.json) {
        console.log(JSON.stringify({
          success: true,
          status: 'running',
          url: `http://${host}:${port}`,
          workspace: workspaceDir,
          nextAction: `Open http://${host}:${port} in your browser`,
        }));
      } else {
        console.log(`Starting pd-console on http://${host}:${port}`);
        console.log(`Workspace: ${workspaceDir}`);
        console.log('Press Ctrl+C to stop');
      }
    }
  }, 2000);

  const cleanup = () => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

// ─── Aggregate entry (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0) ────────

export type ConsoleScopeDecision =
  | { ok: true; scope: ConsoleScope; home: PdHomeSuccess | null }
  | { ok: false; reason: string; nextAction: string };

/**
 * Which scope `pd console open` opens. An explicit `--scope` wins, then
 * `PD_CONSOLE_SCOPE` (the one-switch way back to one-workspace management),
 * then the default: aggregate in a normal install, single in an isolated one.
 * A PD home that cannot be resolved is a refusal — the server would refuse at
 * boot for the same reason, so it is reported here with its own reason.
 */
export function resolveConsoleScope(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  resolveHome: () => PdHomeResolution,
): ConsoleScopeDecision {
  const requested = flag?.trim() || env.PD_CONSOLE_SCOPE?.trim() || undefined;
  if (requested !== undefined && requested !== 'single' && requested !== 'aggregate') {
    return {
      ok: false,
      reason: `Invalid scope: '${requested}'. Must be single or aggregate.`,
      nextAction: 'Use --scope single or --scope aggregate, or unset PD_CONSOLE_SCOPE.',
    };
  }
  if (requested === 'single') return { ok: true, scope: 'single', home: null };
  const home = resolveHome();
  if (!home.ok) {
    return { ok: false, reason: `pd_home_refused:${home.reason}`, nextAction: home.nextAction };
  }
  return { ok: true, scope: requested ?? (home.mode === 'production' ? 'aggregate' : 'single'), home };
}

/** Version of the console package this launcher would start — what the server reports as consoleVersion. */
function installedConsoleVersion(consoleDir: string): string {
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(consoleDir, 'package.json'), 'utf8'));
    const version = typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, 'version') : undefined;
    return typeof version === 'string' && version.length > 0 ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * An aggregate launch in progress. `plan` carries where things stand in the
 * shape the launcher flow already speaks; the rest is what only the
 * aggregate scope knows (which installation, which named workspace, which
 * target was resolved, and whether the launch lock is still held).
 */
export interface AggregateLaunch {
  readonly plan: OrchestratorResult;
  readonly own: ConsoleEntryIdentity;
  readonly explicitWorkspace: string | null;
  /** On reuse: what to open — the base address, or with the target addressed. */
  readonly pageUrl: string;
  readonly target: ConsolePublicTarget | null;
  readonly reusedInstanceId?: string | null;
  /** On reuse: what the Owner should know about how current the reused list is, and about a pointer that could not be written. */
  readonly note?: string;
  /** The named workspace once it is resolved on a freshly started instance. */
  addressedTarget: ConsolePublicTarget | null;
  /** Releases the per-installation launch lock, if this launch still holds it. */
  readonly releaseLock: () => void;
  /**
   * Remembers where the installation's aggregate answered, so every later
   * entry finds it whatever port it prefers. Best effort by design — a
   * pointer that cannot be written costs the next launch a port scan, nothing
   * more — but never a silent one: answers the warning to pass on, or null.
   */
  readonly remember: (instanceId: string | null, port: number, host: string) => string | null;
}

/**
 * Where the normal entry goes, before anything is started (§4.0.2/§4.0.3):
 * the running aggregate of this installation — bindings re-verified, a named
 * workspace resolved on ITS target list — or, under the per-installation
 * launch lock and after a second look inside it, a port for a new one. The
 * lock is handed to the caller only in that last case; every other outcome
 * releases it here.
 */
export async function planAggregateLaunch(input: {
  explicitWorkspace: string | null;
  preferredPort: number;
  host: string;
  home: PdHomeSuccess;
  consoleDir: string;
}): Promise<AggregateLaunch> {
  const own: ConsoleEntryIdentity = {
    installationId: deriveInstallationId(input.home.pdHome),
    ownerScope: processOwnerScope(),
    consoleVersion: installedConsoleVersion(input.consoleDir),
  };
  const entry = (): ConsoleEntryInput => ({ own, workspaceDir: input.explicitWorkspace, preferredPort: input.preferredPort, host: input.host, recordPath: consoleInstanceRecordPath(input.home.pdHome) });
  let held: Extract<ConsoleLaunchLock, { ok: true }> | null = null;
  const releaseLock = (): void => {
    held?.release();
    held = null;
  };
  const remember = (instanceId: string | null, port: number, host: string): string | null => {
    try {
      writeConsoleInstanceRecord(consoleInstanceRecordPath(input.home.pdHome), { installationId: own.installationId, instanceId, host, port, recordedAt: new Date().toISOString() });
      return null;
    } catch (error) {
      // Best effort (see AggregateLaunch.remember) — and said, never swallowed:
      // without this pointer every later entry scans the port window first.
      return `console_instance_record_unwritten: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const withPlan = (plan: OrchestratorResult, extra: Partial<AggregateLaunch> = {}): AggregateLaunch => ({
    plan, own, explicitWorkspace: input.explicitWorkspace, pageUrl: '', target: null, addressedTarget: null, releaseLock, remember, ...extra,
  });
  try {
    let planned = await planConsoleEntry(entry());
    if (planned.status === 'start') {
      const lock = await acquireConsoleLaunchLock({ lockPath: consoleLaunchLockPath(input.home.pdHome) });
      if (!lock.ok) {
        return withPlan({ status: 'failed', url: '', port: input.preferredPort, host: input.host, reused: false, reason: lock.reason, nextAction: lock.nextAction });
      }
      held = lock;
      // Inside the lock, look again: the launcher this one waited for may
      // have started the aggregate in the meantime.
      planned = await planConsoleEntry(entry());
    }
    if (planned.status === 'reused') {
      releaseLock();
      const recordWarning = remember(planned.instanceId, planned.port, planned.host);
      const notes = [planned.note, recordWarning].filter((candidate): candidate is string => candidate !== undefined && candidate !== null);
      return withPlan(
        { status: 'reused', url: planned.url, port: planned.port, host: planned.host, reused: true },
        { pageUrl: planned.pageUrl, target: planned.target, reusedInstanceId: planned.instanceId, ...(notes.length > 0 ? { note: notes.join('; ') } : {}) },
      );
    }
    if (planned.status === 'start') {
      // The lock stays held until the new instance has answered.
      return withPlan({
        status: 'started',
        url: buildConsoleUrl(planned.host, planned.port),
        port: planned.port,
        host: planned.host,
        reused: false,
        ...(planned.replacedStale !== undefined ? { replacedStale: planned.replacedStale } : {}),
        ...(planned.note !== undefined ? { reason: planned.note } : {}),
        ...(planned.nextAction !== undefined ? { nextAction: planned.nextAction } : {}),
      });
    }
    releaseLock();
    return withPlan({ status: 'failed', url: '', port: planned.port, host: planned.host, reused: false, reason: planned.reason, nextAction: planned.nextAction });
  } catch (error) {
    releaseLock();
    throw error;
  }
}

// ─── Seed-friendly launcher (pd console open) — PRI-300 ─────────────────────

/**
 * Launch (or reuse) the PD Console with seed-friendly defaults:
 *   - Default port 3100; auto-falls back to next free port
 *   - Reuses an existing healthy Console if one is already running
 *   - Opens the system browser on success (skipped in --json)
 *   - Refuses non-loopback hosts
 *   - Emits structured reason+nextAction on every failure path
 */
export async function handleConsoleOpen(opts: ConsoleOpenOptions = {}): Promise<void> {
  // 1) Loopback safety (ERR-049: refuse non-loopback) — check FIRST so we
  //    never reveal runtime information about non-loopback hosts and refuse before workspace resolution.
  const rawHost = opts.host ?? '127.0.0.1';
  // Normalize IPv6 bracket notation: [::1] → ::1 (ERR-049)
  const host = normalizeLoopbackHost(rawHost);
  if (!isLoopbackHost(host)) {
    const result: ConsoleLaunchResult = {
      status: 'refused',
      url: '',
      port: 0,
      host,
      workspaceDir: '',
      reused: false,
      browserOpened: false,
      reason: `Non-loopback host refused: '${host}'. Console binds to loopback only.`,
      nextAction: 'Use the default (127.0.0.1) or "localhost". Do not pass --host 0.0.0.0 or a LAN address.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0: the normal entry opens the
  // installation's aggregate Console — every governance workspace, addressed
  // by target; a caller that names one workspace gets that target's view.
  // `--scope single` (and any isolated/experiment home) keeps the
  // one-workspace behavior below unchanged, exact-match reuse included.
  // Decided before anything else about the machine: an unusable scope or PD
  // home is refused with its own reason, whatever else is wrong — and the
  // scope is what decides whether a workspace has to be resolvable at all.
  const scope = resolveConsoleScope(opts.scope, process.env, () => resolvePdHome());
  if (!scope.ok) {
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: 3100,
      host,
      workspaceDir: '',
      reused: false,
      browserOpened: false,
      reason: scope.reason,
      nextAction: scope.nextAction,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // 2) Resolve workspace (ERR-040: fail loud if missing). The aggregate entry
  //    is the one case that needs none: the installation's Console anchors
  //    itself at a workspace it can verify (the Companion opens it without a
  //    workspace to name), so nothing is refused here for that scope. A
  //    workspace that IS resolvable is still passed as the anchor; only an
  //    explicit --workspace is opened as a target.
  let workspaceDir = '';
  try {
    workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  } catch (err) {
    if (scope.scope !== 'aggregate') {
      const message = err instanceof Error ? err.message : String(err);
      const result: ConsoleLaunchResult = {
        status: 'failed',
        url: '',
        port: 0,
        host,
        workspaceDir: '',
        reused: false,
        browserOpened: false,
        reason: 'workspace_missing',
        nextAction: 'Pass --workspace <path>, set PD_WORKSPACE_DIR, or run from within an initialized workspace.',
      };
      if (opts.json) {
        console.log(JSON.stringify({ ...result, message }, null, 2));
      } else {
        console.error(`error: ${message}`);
        console.error(`next: ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }
  }

  // 3) Strict port parsing
  let preferredPort = 3100;
  if (opts.port !== undefined) {
    if (!/^\d+$/.test(opts.port)) {
      const result: ConsoleLaunchResult = {
        status: 'failed',
        url: '',
        port: 0,
        host,
        workspaceDir,
        reused: false,
        browserOpened: false,
        reason: `Invalid --port: '${opts.port}'. Must be an integer 1..65535.`,
        nextAction: 'Use --port 3100 (default) or another valid port number.',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`error: ${result.reason}`);
        console.error(`next:   ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }
    preferredPort = Number(opts.port);
    if (preferredPort < 1 || preferredPort > 65535) {
      const result: ConsoleLaunchResult = {
        status: 'failed',
        url: '',
        port: 0,
        host,
        workspaceDir,
        reused: false,
        browserOpened: false,
        reason: `Invalid --port: '${opts.port}'. Must be an integer 1..65535.`,
        nextAction: 'Use --port 3100 (default) or another valid port number.',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`error: ${result.reason}`);
        console.error(`next:   ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }
  }

  // 3) Check that the console runtime is installed (ERR-040: fail loud if missing)
  const consoleLocation = getConsoleDir();
  if (!consoleLocation) {
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: 0,
      host: '127.0.0.1',
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: 'console_runtime_not_installed',
      nextAction: 'Run: npx create-principles-disciple',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }
  const paths = getInstallLayoutPaths(process.env.HOME || process.env.USERPROFILE || '.');
  const serverEntry = getConsoleServerEntry(paths, consoleLocation.mode);
  if (!fs.existsSync(serverEntry)) {
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: 0,
      host: '127.0.0.1',
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: 'console_server_entry_missing',
      nextAction: `Re-run installer: npx create-principles-disciple (expected ${serverEntry})`,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // EP-06 regression guard (PR #1169): verify web UI bundle exists before launch.
  // Without dist/web/index.html the server returns 404 "Run npm run build:ui first"
  // — a fatal first-impression bug for new users.
  const webIndex = getConsoleWebIndex(paths, consoleLocation.mode);
  if (!fs.existsSync(webIndex)) {
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: 0,
      host: '127.0.0.1',
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: 'console_web_ui_missing',
      nextAction: `Re-run installer: npx create-principles-disciple (expected ${webIndex})`,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // 4) Plan the launch (reuse or fresh bind). In the aggregate scope the plan
  // comes from the running aggregate of this installation or — under the
  // per-installation launch lock — from a second look before a fresh start.
  let aggregate: AggregateLaunch | null = null;
  let plan;
  try {
    if (scope.scope === 'aggregate' && scope.home !== null) {
      aggregate = await planAggregateLaunch({
        explicitWorkspace: opts.workspace !== undefined && opts.workspace.trim().length > 0 ? path.resolve(opts.workspace) : null,
        preferredPort,
        host,
        home: scope.home,
        consoleDir: consoleLocation.dir,
      });
      ({ plan } = aggregate);
    } else {
      plan = await planConsoleLaunch({ workspaceDir, preferredPort, host });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: preferredPort,
      host,
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: 'launch_plan_error',
      nextAction: 'Inspect logs and retry.',
    };
    if (opts.json) {
      console.log(JSON.stringify({ ...result, message }, null, 2));
    } else {
      console.error(`error: launch plan failed: ${message}`);
    }
    process.exit(1);
    return;
  }

  if (plan.status === 'refused') {
    const result: ConsoleLaunchResult = {
      status: 'refused',
      url: '',
      port: plan.port,
      host: plan.host,
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: plan.reason,
      nextAction: plan.nextAction,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // Aggregate scope: a plan that could not name a Console (no port, targets
  // unverifiable, a named workspace that is not a target) is a structured
  // failure — it never falls through to a spawn.
  if (plan.status === 'failed' && aggregate !== null) {
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: plan.port,
      host: plan.host,
      workspaceDir,
      reused: false,
      browserOpened: false,
      scopeMode: 'aggregate',
      reason: plan.reason,
      nextAction: plan.nextAction,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  if (plan.status === 'reused') {
    // Existing console — verify health one more time (already healthy from plan, but be safe)
    const health = await probeConsoleHealth({ host: plan.host, port: plan.port });
    if (!health.healthy || (aggregate !== null && (health.identity?.instanceId !== aggregate.reusedInstanceId
        || !judgeStartedInstance(health, aggregate.own).ok))) {
      const result: ConsoleLaunchResult = {
        status: 'failed',
        url: '',
        port: plan.port,
        host: plan.host,
        workspaceDir,
        reused: false,
        browserOpened: false,
        reason: `port_in_use_by_non_console: ${health.reason ?? 'health probe failed'}`,
        nextAction: 'Stop the conflicting process, or use --port <free> to bind a different port.',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`error: ${result.reason}`);
        console.error(`next:   ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }
    // Reused path — do not spawn. Optionally open browser. The aggregate names
    // its target in the page it opens; `url` stays the instance's base address.
    const pageUrl = aggregate?.pageUrl ?? plan.url;
    let browserOpened = false;
    let browserWarning: string | undefined;
    if (!opts.json && !opts.noBrowser) {
      const result = await openBrowser(pageUrl);
      browserOpened = result.opened;
      if (!result.opened) {
        browserWarning = result.reason;
      }
    }
    const out: ConsoleLaunchResult = {
      status: 'reused',
      url: plan.url,
      port: plan.port,
      host: plan.host,
      workspaceDir,
      reused: true,
      browserOpened,
      scopeMode: aggregate !== null ? 'aggregate' : 'single',
      ...(aggregate !== null ? { pageUrl } : {}),
      ...(health.identity?.installationId && health.identity.instanceId
        ? { installationId: health.identity.installationId, instanceId: health.identity.instanceId } : {}),
      ...(aggregate?.target !== null && aggregate?.target !== undefined
        ? { workspaceRef: aggregate.target.workspaceRef, bindingRevision: aggregate.target.bindingRevision }
        : {}),
      ...(aggregate?.note !== undefined ? { reason: aggregate.note } : {}),
      // Echoed for Companion builds that predate the token removal; see
      // ConsoleAuthenticationMode. Never used for a local decision.
      ...(health.authenticationMode ? { authenticationMode: health.authenticationMode } : {}),
      nextAction: browserOpened
        ? 'Browser opened to the running Console.'
        : `Open ${pageUrl} in your browser to access the Console.`,
    };
    if (browserWarning) out.reason = out.reason ? `${out.reason}; browser_open_failed: ${browserWarning}` : `browser_open_failed: ${browserWarning}`;
    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Reusing existing Console at ${plan.url}`);
      if (browserOpened) {
        console.log('Browser opened.');
      } else if (browserWarning) {
        console.log(`Browser not opened: ${browserWarning}`);
        console.log(out.nextAction);
      } else {
        console.log(out.nextAction);
      }
    }
    return;
  }

  // 5) Fresh spawn path
  // Runtime dependency integrity check — only here, NOT before the reuse
  // probe above. A healthy console already running (reused) has its modules
  // loaded in memory; broken disk slots (dangling junction / empty shell left
  // by an interrupted update) must not prevent reusing it. Only when we are
  // about to execute the local console bytes do the local bytes need to be
  // resolvable. The server statically imports @principles/core/runtime and
  // @principles/host-runtime, and reads plugin governance exports from
  // principles-disciple; without this check a broken install crashes with
  // ERR_MODULE_NOT_FOUND which the Companion reports as the opaque
  // console_cli_exited_before_result.
  const integrityError = checkConsoleRuntimeDependencies(consoleLocation.dir);
  if (integrityError) {
    // Nothing will be started under the launch lock this plan still holds.
    aggregate?.releaseLock();
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: plan.port,
      host: plan.host,
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: 'console_runtime_dependency_broken',
      nextAction: `Re-run installer: npx create-principles-disciple (${integrityError})`,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // In the aggregate scope the instance is asked for every target of the
  // installation (§4.0); the single scope passes no scope flag and keeps the
  // server's default of one bound workspace. An aggregate entry that named no
  // workspace passes none: the instance then anchors itself at a verified
  // target rather than at whatever directory this launcher happens to run in.
  const args = [
    serverEntry,
    ...(workspaceDir !== '' ? ['--workspace', workspaceDir] : []),
    '--port', String(plan.port), '--host', plan.host,
    ...(aggregate !== null ? ['--scope', 'aggregate'] : []),
  ];

  const child: ChildProcess = spawn(process.execPath, args, {
    stdio: opts.json ? 'pipe' : 'inherit',
    env: { ...process.env },
    // The server may be started by a console-less parent (the installer's
    // auto-launch, the Companion): without this Windows gives it a visible
    // terminal window. With an inherited terminal (interactive use) it is a
    // no-op — the terminal window is not the child's to hide.
    windowsHide: true,
  });

  // The server explains a refusal on its stderr (for instance: no workspace of
  // this installation can be verified). With --json that stream is a pipe
  // nobody shows, so its tail is kept to relay the reason instead of a bare
  // exit code.
  let stderrTail = '';
  // Said, never swallowed: a pointer that could not be written costs the next
  // entry a port scan, and the Owner is told so on the success path.
  let recordWarning: string | null = null;
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4_000);
  });

  let resolved = false;
  const resolveOnce = (fn: () => void) => {
    if (resolved) return;
    resolved = true;
    fn();
  };

  const cleanup = () => {
    resolveOnce(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      aggregate?.releaseLock();
      process.exit(0);
    });
  };

  child.on('error', (err) => {
    resolveOnce(() => {
      aggregate?.releaseLock();
      const result: ConsoleLaunchResult = {
        status: 'failed',
        url: '',
        port: plan.port,
        host: plan.host,
        workspaceDir,
        reused: false,
        browserOpened: false,
        reason: `console_spawn_failed: ${err.message}`,
        nextAction: 'Check Node.js and package path configuration.',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`error: ${result.reason}`);
      }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      process.exit(1);
    });
  });

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // 7) Wait for console ready (bounded poll)
  const readyDeadline = Date.now() + (aggregate !== null ? AGGREGATE_READY_TIMEOUT_MS : READY_TIMEOUT_MS);
  let ready = false;
  let readyIdentity: Awaited<ReturnType<typeof probeConsoleHealth>>['identity'];
  let readyAuthenticationMode: 'authenticated' | 'no_auth' | undefined;
  while (Date.now() < readyDeadline) {
    if (child.exitCode !== null) break;
    const h = await probeConsoleHealth({ host: plan.host, port: plan.port, timeoutMs: 1000 });
    if (h.healthy) {
      ready = true;
      readyAuthenticationMode = h.authenticationMode;
      readyIdentity = h.identity;
      break;
    }
    await sleep(250);
  }

  if (child.exitCode !== null && child.exitCode !== 0) {
    aggregate?.releaseLock();
    // A refusal the server stated is relayed as such — its reason and its
    // next step, with the server's own words attached; anything else keeps
    // the exit code as the reason.
    const refusal = readConsoleRefusal(stderrTail);
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: plan.port,
      host: plan.host,
      workspaceDir,
      reused: false,
      browserOpened: false,
      ...(aggregate !== null ? { scopeMode: 'aggregate' as const } : {}),
      reason: refusal !== null ? `console_refused: ${refusal.reason}` : `console_exited_with_code_${child.exitCode}`,
      nextAction: refusal?.nextAction ?? 'Check console logs above. Re-run: npx create-principles-disciple',
    };
    if (opts.json) {
      console.log(JSON.stringify(
        stderrTail.trim().length > 0 ? { ...result, message: stderrTail.trim().slice(-1_200) } : result,
        null,
        2,
      ));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(typeof child.exitCode === 'number' ? child.exitCode : 1);
    return;
  }

  if (!ready) {
    aggregate?.releaseLock();
    // Clean up: kill the orphan child
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const result: ConsoleLaunchResult = {
      status: 'failed',
      url: '',
      port: plan.port,
      host: plan.host,
      workspaceDir,
      reused: false,
      browserOpened: false,
      reason: 'console_health_check_timeout',
      nextAction: aggregate !== null
        ? `The new Console did not finish verifying this installation's workspaces within ${AGGREGATE_READY_TIMEOUT_MS / 1000}s. Run pd service status in a terminal to see what each host answers, then retry.`
        : 'Increase timeout, free system resources, or re-run: npx create-principles-disciple',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`error: ${result.reason}`);
      console.error(`next:   ${result.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // Aggregate scope: prove the instance that answered is the one this
  // launcher started, then resolve a named workspace on ITS target list. A
  // workspace the discovery did not authorize is a failure, never a fallback
  // to the startup directory — the instance stays up (it is the
  // installation's) and the entry says exactly what to do instead.
  if (aggregate !== null) {
    const answered = await probeConsoleHealth({ host: plan.host, port: plan.port });
    const verdict = judgeStartedInstance(answered, aggregate.own);
    if (!verdict.ok) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      aggregate.releaseLock();
      const result: ConsoleLaunchResult = {
        status: 'failed', url: '', port: plan.port, host: plan.host, workspaceDir, reused: false, browserOpened: false, scopeMode: 'aggregate',
        reason: verdict.reason, nextAction: verdict.nextAction,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`error: ${result.reason}`);
        console.error(`next:   ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }
    readyIdentity = answered.identity;
    recordWarning = aggregate.remember(answered.identity?.instanceId ?? null, plan.port, plan.host);
    // The launch lock spans "nothing is running" up to this moment: the new
    // instance has answered AND the installation points at it, so a second
    // launcher now finds it — whatever port that launcher prefers.
    aggregate.releaseLock();
    if (aggregate.explicitWorkspace !== null) {
      const targets = await waitForConsoleTargets(plan.host, plan.port);
      const ref = deriveWorkspaceRefOfDirectory(aggregate.explicitWorkspace);
      const target = targets.ok ? targets.catalog.targets.find((candidate) => candidate.workspaceRef === ref) ?? null : null;
      if (target === null || !target.readable) {
        const url = buildConsoleUrl(plan.host, plan.port);
        const unreadable = target !== null && !target.readable;
        const result: ConsoleLaunchResult = {
          status: 'failed', url, pageUrl: url, port: plan.port, host: plan.host, workspaceDir, reused: false, browserOpened: false, scopeMode: 'aggregate',
          serverPid: typeof child.pid === 'number' ? child.pid : undefined,
          reason: unreadable ? (target?.conflict === true ? 'console_target_conflict' : 'console_target_unreadable') : 'console_target_unknown',
          nextAction: unreadable
            ? (target?.nextAction ?? `The workspace '${target?.name}' is ${target?.discoveryVerdict} in the host discovery; fix the binding, then open ${url} and refresh.`)
            : `'${aggregate.explicitWorkspace}' is not a workspace this installation bound to a host, so the aggregate Console did not open it. Open ${url} to see the workspaces it serves, or manage this directory on its own with: pd console open --scope single --workspace <dir>`,
        };
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.error(`error: ${result.reason}`);
          console.error(`next:   ${result.nextAction}`);
        }
        process.exit(1);
        return;
      }
      aggregate.addressedTarget = target;
    }
  }

  // 7) Console is ready → optionally open browser, emit result, then keep child running
  // In the aggregate scope a named workspace is opened by its target; the
  // default entry opens the instance itself and its workspace list.
  const startedTarget = aggregate?.addressedTarget ?? null;
  const startedPageUrl = startedTarget !== null ? buildTargetPageUrl(plan.host, plan.port, startedTarget.workspaceRef) : plan.url;
  let browserOpened = false;
  let browserWarning: string | undefined;
  if (!opts.json && !opts.noBrowser) {
    const r = await openBrowser(startedPageUrl);
    browserOpened = r.opened;
    if (!r.opened) browserWarning = r.reason;
  }

  const out: ConsoleLaunchResult = {
    status: 'started',
    url: plan.url,
    port: plan.port,
    host: plan.host,
    workspaceDir,
    reused: false,
    browserOpened,
    scopeMode: aggregate !== null ? 'aggregate' : 'single',
    ...(aggregate !== null ? { pageUrl: startedPageUrl } : {}),
    ...(readyIdentity?.installationId && readyIdentity.instanceId
      ? { installationId: readyIdentity.installationId, instanceId: readyIdentity.instanceId } : {}),
    ...(startedTarget !== null ? { workspaceRef: startedTarget.workspaceRef, bindingRevision: startedTarget.bindingRevision } : {}),
    // Echoed for Companion builds that predate the token removal; see
    // ConsoleAuthenticationMode. Never used for a local decision.
    ...(readyAuthenticationMode ? { authenticationMode: readyAuthenticationMode } : {}),
    nextAction: browserOpened
      ? 'Browser opened to the Console. Press Ctrl+C to stop.'
      : `Open ${startedPageUrl} in your browser. Press Ctrl+C to stop.`,
  };
  if (typeof child.pid === 'number') out.serverPid = child.pid;
  if (plan.replacedStale) out.replacedStale = plan.replacedStale;
  if (plan.reason) out.reason = plan.reason;
  if (recordWarning !== null) out.reason = out.reason ? `${out.reason}; ${recordWarning}` : recordWarning;
  // The plan's nextAction (e.g. how to reclaim the preferred port held by an
  // unkillable stale console) is operator guidance, not a launch hint —
  // append it to the generic browser message so both channels carry it.
  if (plan.nextAction) out.nextAction = (out.nextAction ? `${out.nextAction} ` : '') + plan.nextAction;
  if (browserWarning) {
    out.reason = out.reason ? `${out.reason}; browser_open_failed: ${browserWarning}` : `browser_open_failed: ${browserWarning}`;
  }

  if (opts.json) {
    // Single JSON object on stdout, then keep child attached. The Companion's
    // draft-state path needs a workspace; an aggregate entry that named none
    // has none to offer (the instance anchored itself).
    console.log(JSON.stringify(
      out.status === 'started' && process.env.PD_INVOCATION_SOURCE === 'companion' && workspaceDir !== ''
        ? { ...out, companionDraftStateDbPath: resolveStateDbPath(workspaceDir) }
        : out,
      null,
      2,
    ));
  } else {
    console.log(`\nConsole ready: ${plan.url}`);
    if (aggregate !== null) {
      console.log(`Scope:        every workspace of this installation${startedTarget !== null ? ` — opened at workspace target '${startedTarget.name}' (${startedTarget.hostKinds.join(', ')})` : ''}`);
    }
    console.log(workspaceDir !== ''
      ? `Workspace:    ${workspaceDir}`
      : 'Workspace:    (none named — the Console anchored itself at a workspace of this installation)');
    if (plan.reason) console.log(`Note:         ${plan.reason}`);
    if (recordWarning !== null) console.log(`Warning:      ${recordWarning}`);
    if (plan.nextAction) console.log(`Next:         ${plan.nextAction}`);
    if (browserOpened) {
      console.log('Browser opened. Press Ctrl+C to stop.');
    } else {
      if (browserWarning) {
        console.log(`Browser not opened: ${browserWarning}`);
      }
      console.log(`Open ${startedPageUrl} in your browser. Press Ctrl+C to stop.`);
    }
  }
}
