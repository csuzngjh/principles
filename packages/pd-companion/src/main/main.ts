/* eslint-disable @typescript-eslint/no-use-before-define -- supervision/tray/polling form a reference cycle; helpers declared in reading order, matching codebase convention (see rulehost-pipeline-runner.ts) */

/**
 * PD Companion — Electron main process (PRI-526).
 *
 * Thin glue around the pure-logic lib layer: tray + window + supervisor
 * wiring + notifications + autostart. The companion does NOT embed the
 * console server — it spawns `pd console open --json --no-browser`
 * with the SYSTEM Node (better-sqlite3 ABI constraint) and supervises it.
 */

import { rulePopup } from './rule-attention.js';
import { acceptReadings, bindNoticePolling, type ScopedNotice, type NoticeReply } from './notice-targets.js';
import { createFeedbackDraftWindow, sendFeedbackPrivate } from './feedback-draft-window.js';
import type { LocalDraftScopeReader } from '../lib/local-feedback-draft.js';
import { app, BrowserWindow, Menu, Notification, Tray, nativeImage } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildConsoleOpenArgs,
  resolveActiveRecordPath,
  resolveInstalledRuntime,
  resolvePdCliEntry,
  resolvePluginPackageJson,
} from '../lib/locate.js';
import { getInstallLayoutPaths, type InstallManifestWarning } from '@principles/install-layout';
import {
  tryParseConsoleOpenOutput,
  parsePluginVersion,
  pageToOpen,
  LaunchResultError,
  type ConsoleOpenResult,
} from '../lib/launch-result.js';
import { entryFileVerdict, errnoCode } from '../lib/entry-verdict.js';
import { ConsoleSupervisor, ENTRY_PENDING_REASON_PREFIX } from '../lib/supervisor.js';
import { judgeVersionChangeLaunch, killManagedServerAndWait, ownedManagedHandle, realProcessOps, type ManagedServerHandle } from '../lib/version-handover.js';
import { judgeReleaseWatch, readActiveRelease, type ActiveReleaseRead, type ReleaseIdentity } from '../lib/release-watch.js';
import { buildDegradedPageHtml, describeDegraded } from '../lib/degraded.js';
import {
  defaultCompanionState,
  markUpdateNotified,
  parseCompanionState,
  type CompanionState,
} from '../lib/state-store.js';
import {
  parseUpdateCheckResponse,
  shouldNotifyUpdate,
} from '../lib/poller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_USER_MODEL_ID = 'party.principles.disciple.companion';
const POLL_INTERVAL_MS = 30_000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LAUNCH_RESULT_TIMEOUT_MS = 30_000;
const CONSECUTIVE_POLL_FAILURES_BEFORE_RESTART = 3;

const supervisor = new ConsoleSupervisor();
let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let cliChild: ChildProcess | undefined;
let state: CompanionState = defaultCompanionState();
let stateFilePath = '';
let logFilePath = '';
let extDir: string | undefined;
let installedPluginDir: string | undefined;
/** `~/.pd/active.json` — the installation authority the version watch decides on (PRI-1016). */
let activeRecordPath: string | undefined;
let ruleBinding: ReturnType<typeof bindNoticePolling> | undefined;
let ruleNotices: ScopedNotice[] | undefined;
let rulesPartial = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let updateTimer: ReturnType<typeof setInterval> | undefined;
/** The single pending restart retry (see scheduleRestartRetry). */
let restartRetryTimer: ReturnType<typeof setTimeout> | undefined;
let quitting = false;
let consecutivePollFailures = 0;
/**
 * The plugin component version the currently running Console was launched
 * against. DIAGNOSTIC ONLY (logs, degraded detail) — it is a component axis
 * and must never decide a restart; see `serverStartedRelease` (PRI-1016).
 */
let serverStartedVersion: string | undefined;
/**
 * The installation authority (`~/.pd/active.json`) the currently running
 * Console was launched against. The version watch and the hand-over gate
 * decide on this identity, because it flips exactly once per applied release —
 * including releases that change no component version — and it moves back when
 * a transaction rolls over. Undefined means no attributable baseline: nothing
 * is killed on a guess.
 */
let serverStartedRelease: ReleaseIdentity | undefined;
let currentPort: number | undefined;
/** The last authority-read failure reason already logged, so a broken record
 *  is reported once per change instead of every 30s poll tick. */
let lastAuthorityWatchReason: string | undefined;
/**
 * The release identity the update chain activated, captured while a
 * version-change hand-over is in flight. A freshly spawned Console is only
 * accepted as the new release when the installation authority it was launched
 * from still reads this, so `reused` or a stale old process can never be
 * mistaken for a completed upgrade (PRI-1012 P1). Cleared when the hand-over
 * reaches any conclusion (accepted, mismatched, failed) or when an Owner stop
 * cancels it — never at spawn time, or every retry of the chain would launch
 * ungated.
 */
let pendingTargetRelease: ReleaseIdentity | undefined;
/**
 * CLI children whose exit is EXPECTED (a version-change hand-over stopped
 * them). Their exit event must not burn the crash-restart budget or schedule a
 * competing retry — the hand-over itself owns the respawn. Bounded: at most
 * one entry per hand-over, removed when the exit fires.
 */
const expectedExitChildren = new Set<ChildProcess>();

// ─── Logging (no tokens, no full URLs — ports and pids only) ────────────────

function log(event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
  try {
    fs.appendFileSync(logFilePath, `${line}\n`, 'utf8');
  } catch {
    /* logging must never crash the app */
  }
}

// ─── State persistence ───────────────────────────────────────────────────────

function loadState(): void {
  try {
    const raw = fs.readFileSync(stateFilePath, 'utf8');
    state = parseCompanionState(JSON.parse(raw) as unknown);
  } catch {
    state = defaultCompanionState();
  }
}

function saveState(candidate: CompanionState = state): boolean {
  try {
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    const pending = stateFilePath + '.new';
    fs.writeFileSync(pending, JSON.stringify(candidate, null, 2), 'utf8');
    fs.renameSync(pending, stateFilePath);
    return true;
  } catch (err) {
    log('state_save_failed', { message: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

// ─── Spawn argument hardening ────────────────────────────────────────────────

/** Only pass the stored workspace override when it is a safe existing directory. */
function validatedWorkspaceOverride(): string | undefined {
  const candidate = state.workspaceOverride;
  if (candidate === undefined) return undefined;
  if (!path.isAbsolute(candidate)) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(candidate)) return undefined;
  try {
    return fs.statSync(candidate).isDirectory() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

// ─── Window ──────────────────────────────────────────────────────────────────

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    icon: iconPath(),
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, '..', 'preload.cjs') },
  });
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (!tray) {
      setImmediate(() => app.quit());
      return;
    }
    mainWindow?.hide();
    maybeFirstHideNotice();
  });
}

function iconPath(): string {
  return path.join(__dirname, '..', '..', 'assets', 'icon.png');
}

function showWindow(hash?: string): void {
  if (mainWindow === undefined) return;
  const s = supervisor.getState();
  if (s.kind === 'running' && hash !== undefined) {
    void mainWindow.loadURL(`${s.url}/${hash}`);
  }
  mainWindow.show();
  mainWindow.focus();
}

function showDegradedPage(reason: Parameters<typeof describeDegraded>[0], detail?: string, nextAction?: string): void {
  const info = describeDegraded(reason, detail, nextAction);
  const html = buildDegradedPageHtml(info);
  void mainWindow?.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  mainWindow?.show();
}

function maybeFirstHideNotice(): void {
  if (state.firstRunNoticeShown) return;
  state.firstRunNoticeShown = true;
  saveState();
  tray?.displayBalloon({
    title: 'PD Companion 仍在运行',
    content: '窗口已关闭，但 Companion 会驻留在系统托盘继续监听待审批通知。可在托盘菜单中退出或关闭开机自启。',
  });
  log('first_hide_notice_shown');
}

// ─── Process supervision ─────────────────────────────────────────────────────

/**
 * Reap the processes this app spawned: the console server PID when the CLI
 * reported one, plus the CLI wrapper itself. On Windows process.kill()
 * terminates unconditionally; for older pd-cli builds without serverPid the
 * server follows its dead CLI parent (broken stdio pipe) — verified in the
 * PRI-526 smoke run. Callers must only invoke this when
 * supervisor.ownsProcess() — a reused external console must never be killed.
 */
function killSpawnedTree(child: ChildProcess | undefined): void {
  const serverState = supervisor.getState();
  const serverPid = serverState.kind === 'running' && serverState.mode === 'managed' ? serverState.serverPid : undefined;
  if (serverPid !== undefined) {
    try { process.kill(serverPid); } catch { /* already gone */ }
  }
  const cliPid = child?.pid;
  if (cliPid !== undefined) {
    try { process.kill(cliPid); } catch { /* already gone */ }
  }
}

function stopServer(): void {
  ruleBinding = undefined;
  ruleNotices = undefined;
  feedbackScope = null;
  feedbackDraftWindow.hideIfBindingChanged();
  // Cancelling a pending retry is part of stopping: an Owner-initiated restart
  // must not be joined later by the timer of the chain it replaced. An Owner
  // stop likewise cancels an in-flight version-change hand-over — the next
  // launch is the Owner's, not the update chain's.
  clearRestartRetry();
  pendingTargetRelease = undefined;
  // An Owner stop also drops the attribution baseline: the next launch is the
  // Owner's, and a new Console must re-read which release it started on rather
  // than let a stale baseline suppress (or trigger) the next hand-over.
  serverStartedRelease = undefined;
  supervisor.markIntentionalStop();
  if (supervisor.ownsProcess()) {
    killSpawnedTree(cliChild);
  }
}

/**
 * Kill the currently owned managed Console and wait for it to truly exit,
 * without touching the supervisor's `intentionalStop` flag — this path is a
 * version-change hand-over, not an Owner stop, so the restarting guard must
 * stay intact for the scheduled respawn. The killable handle must be
 * snapshotted (via `ownedManagedHandle`) BEFORE the caller moves the machine
 * to `restarting`: afterwards the ownership evidence no longer reads as
 * running, and a late snapshot made this kill a silent no-op (PRI-1012 P1).
 *
 * Returns whether the exit was CONFIRMED — neither the server PID nor the CLI
 * wrapper PID is alive any longer. False after `timeoutMs`: the old process
 * is then abandoned rather than blocking the upgrade forever, and the retry
 * ladder keeps trying to take the port. Never touches an `attached` external
 * Console.
 */
async function killManagedServerAndConfirm(handle: ManagedServerHandle, timeoutMs = 5_000): Promise<boolean> {
  return killManagedServerAndWait(handle, realProcessOps, { timeoutMs });
}

function readInstalledVersion(): string | undefined {
  if (installedPluginDir === undefined) return undefined;
  try {
    return parsePluginVersion(fs.readFileSync(resolvePluginPackageJson(installedPluginDir), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Read the installation authority for the current process decision. An
 * unresolved path (no home) is reported with its own reason rather than
 * silently reading nothing.
 */
function readActiveRecord(): ActiveReleaseRead {
  if (activeRecordPath === undefined) return { ok: false, reason: 'active_record_path_unresolved' };
  return readActiveRelease(activeRecordPath, fs);
}

function startSupervision(): void {
  const home = app.getPath('home');
  const paths = getInstallLayoutPaths(home);
  activeRecordPath = resolveActiveRecordPath(home);
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8')) as unknown;
  } catch (err) {
    log('install_manifest_read_failed', { code: errnoCode(err) });
    manifest = undefined;
  }
  const outcome = resolveInstalledRuntime({
    homeDir: home,
    manifest,
    canonicalRuntimeExists: fs.existsSync(paths.runtimeDir),
    legacyExtensionExists: fs.existsSync(paths.openClawExtensionDir),
  });
  logManifestWarnings(outcome?.warnings);
  const runtime = outcome?.runtime;
  extDir = runtime?.root;
  installedPluginDir = runtime?.pluginRoot;
  if (extDir === undefined) {
    // Distinct failure causes reach the Owner distinctly (rc-9): a manifest
    // written by a newer PD reads as "update the Companion", structural
    // damage as "PD not installed" — never a blanket wrong message.
    const missing = outcome?.missing;
    supervisor.start();
    supervisor.onLaunchFailure({
      reason: missing?.reason ?? 'install_runtime_missing',
      nextAction: missing?.nextAction,
    });
    const s = supervisor.getState();
    if (s.kind === 'degraded') showDegradedPage(s.reason, s.detail, s.nextAction);
    log('pd_not_installed', { reason: missing?.reason ?? 'no_home' });
    rebuildTrayMenu();
    return;
  }
  if (runtime?.fallbackReason !== undefined) {
    log('install_layout_legacy_fallback', { reason: runtime.fallbackReason });
  }
  const coldStartEntry = entryFileVerdict(resolvePdCliEntry(extDir));
  if (!coldStartEntry.ok && coldStartEntry.transient && runtime?.fallbackReason === undefined) {
    // PRI-1012: during the update window the entry is simply not laid yet, and
    // a boot-time autostart lands exactly here. Let spawnCli() run its bounded
    // entry wait instead of degrading — the degraded copy for this reason tells
    // the Owner to re-run the installer, which §1.1 forbids against a healthy
    // install. A legacy-fallback layout is a different cause (this Companion
    // build cannot read the newer manifest) and keeps its own diagnosis below.
    if (!supervisor.start()) return;
    spawnCli();
    return;
  }
  if (!coldStartEntry.ok) {
    // Runtime resolved but the CLI entry is gone — a corrupt runtime is its
    // own cause, separate from a missing install or an incompatible manifest.
    // When the layout only resolved via legacy fallback BECAUSE the manifest
    // version is newer than this reader (the 2026-10-16 incident machine
    // shape), the Owner must see the update-the-Companion cause, not a
    // blanket "runtime not installed".
    const reason = runtime?.fallbackReason ?? 'console_runtime_not_installed';
    supervisor.start();
    supervisor.onLaunchFailure({ reason });
    const s = supervisor.getState();
    if (s.kind === 'degraded') showDegradedPage(s.reason, s.detail, s.nextAction);
    log('pd_runtime_unusable', { mode: runtime?.mode, reason, root: extDir, detail: coldStartEntry.detail });
    rebuildTrayMenu();
    return;
  }
  if (!supervisor.start()) return;
  spawnCli();
}

// ─── Install manifest warnings ───────────────────────────────────────────────

/** Forward-compatibility warnings are structured events, deduped per signature so repeated manifest reads cannot spam. */
const loggedManifestWarningSignatures = new Set<string>();
function logManifestWarnings(warnings: readonly InstallManifestWarning[] | undefined): void {
  if (warnings === undefined) return;
  for (const warning of warnings) {
    const signature = `${warning.code}:${warning.host}`;
    if (loggedManifestWarningSignatures.has(signature)) continue;
    loggedManifestWarningSignatures.add(signature);
    log('install_manifest_warning', { code: warning.code, host: warning.host });
  }
}

type RestartRetryReason = 'server_exit' | 'attached_server_lost' | 'version_change' | 'entry_wait';

/**
 * Four paths schedule a restart retry (crash ladder, attached-server-lost,
 * version change, pd-cli entry wait), and each fire is gated on `restarting`.
 * With independent timers two chains can be alive at once — a tray restart
 * during a long entry wait re-arms the machine while the old timer is still
 * due, and when the entry finally appears both spawn, so the second CLI returns
 * `reused`, the supervisor stops owning the process and quit leaks a child.
 * One handle makes "at most one retry pending" structural. A fire that the
 * state guard rejects is logged: a retry that silently never ran is exactly the
 * SILENT_NO_SPAWN shape seen in the field evidence.
 */
function scheduleRestartRetry(delayMs: number, why: RestartRetryReason): void {
  clearRestartRetry();
  restartRetryTimer = setTimeout(() => {
    restartRetryTimer = undefined;
    const s = supervisor.getState();
    if (quitting || s.kind !== 'restarting') {
      log('restart_retry_skipped', { why, quitting, state: s.kind });
      return;
    }
    log('restart_retry_fired', { why, attempt: s.attempt, reason: s.reason });
    spawnCli();
  }, delayMs);
}

function clearRestartRetry(): void {
  if (restartRetryTimer !== undefined) clearTimeout(restartRetryTimer);
  restartRetryTimer = undefined;
}

function spawnCli(): void {
  // NOTE: pendingTargetRelease is deliberately NOT cleared here — a version
  // hand-over re-enters this function through the retry ladder, and clearing
  // at the door would launch the new attempt ungated, letting a `reused` old
  // process pass as the upgraded one (PRI-1012 P1). The marker is cleared when
  // the hand-over reaches a conclusion (handleLaunchResult) or is cancelled
  // (stopServer).
  if (extDir === undefined) return;
  // spawn argv hardening: program is the literal 'node' (resolved via PATH by
  // the OS — never env-controlled); every path argument is validated above.
  // The workspace override comes from a local state file and only reaches
  // argv after validatedWorkspaceOverride() confirms it is a real directory.
  const entry = resolvePdCliEntry(extDir);
  const entryCheck = entryFileVerdict(entry);
  if (!entryCheck.ok) {
    // PRI-1012: the update chain flips the installed version marker before it
    // lays the component dirs, so a not-yet-present entry is a transient state
    // of a healthy install. Wait it out (bounded) and log what was decided,
    // instead of degrading on the first stat failure with no trace.
    if (!entryCheck.transient) {
      pendingTargetRelease = undefined;
      supervisor.onSpawnError(undefined, entryCheck.detail);
      log('pd_cli_entry_rejected', { entry, detail: entryCheck.detail, state: supervisor.getState().kind });
      reflectSupervisorState();
      return;
    }
    const delay = supervisor.onEntryMissing(entryCheck.detail);
    // What tells a race from damage is the release pair: `fromReleaseId !=
    // targetReleaseId` means the installation authority moved since this process
    // was launched, i.e. a release landed and its components are still being
    // laid. The component pair above is kept for the older log readers, but the
    // marker alone no longer proves anything — a release can land without
    // bumping it (PRI-1016).
    const authority = readActiveRecord();
    log('pd_cli_entry_not_ready', {
      entry,
      detail: entryCheck.detail,
      state: supervisor.getState().kind,
      willRetryInMs: delay ?? 0,
      waitsLeft: supervisor.entryWaitsLeft(),
      fromVersion: serverStartedVersion,
      targetVersion: readInstalledVersion(),
      fromReleaseId: serverStartedRelease?.releaseId,
      targetReleaseId: authority.ok ? authority.identity.releaseId : undefined,
      authorityUnavailable: authority.ok ? undefined : authority.reason,
    });
    reflectSupervisorState();
    if (delay !== undefined) scheduleRestartRetry(delay, 'entry_wait');
    return;
  }
  const args = [entry, ...buildConsoleOpenArgs({
    workspaceDir: validatedWorkspaceOverride(),
  })];
  consecutivePollFailures = 0;
  log('spawning_cli', { port: currentPort });

  let child: ChildProcess;
  try {
    child = spawn('node', args, {
      env: { ...process.env, PD_INVOCATION_SOURCE: 'companion' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Companion is a console-less GUI parent and must hide the console of
      // every program it starts.
      windowsHide: true,
    });
  } catch (err) {
    supervisor.onSpawnError(undefined, err instanceof Error ? err.message : String(err));
    return;
  }
  cliChild = child;

  let stdoutBuffer = '';
  let resultSeen = false;
  let stderrTail = '';
  const timeout = setTimeout(() => {
    if (!resultSeen) {
      log('launch_result_timeout');
      supervisor.onLaunchFailure({ reason: 'console_health_check_timeout', nextAction: '查看 Companion 日志与控制台输出，稍后从托盘重试。' });
      killSpawnedTree(child);
      reflectSupervisorState();
    }
  }, LAUNCH_RESULT_TIMEOUT_MS);

  child.on('error', (err: Error & { code?: string }) => {
    if (resultSeen) {
      log('cli_late_error', { code: err.code });
      return;
    }
    clearTimeout(timeout);
    supervisor.onSpawnError(err.code, err.message);
    log('cli_spawn_error', { code: err.code });
    reflectSupervisorState();
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    if (resultSeen) return;
    stdoutBuffer += chunk.toString('utf8');
    let parsed;
    try {
      parsed = tryParseConsoleOpenOutput(stdoutBuffer);
    } catch (err) {
      clearTimeout(timeout);
      const message = err instanceof LaunchResultError ? err.message : String(err);
      supervisor.onLaunchFailure({ reason: `console_output_invalid: ${message}` });
      killSpawnedTree(child);
      log('cli_output_invalid', {});
      reflectSupervisorState();
      return;
    }
    if (parsed === undefined) return;
    resultSeen = true;
    clearTimeout(timeout);
    if (cliChild === child && child.exitCode === null) handleLaunchResult(parsed);
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  child.on('exit', (code) => {
    clearTimeout(timeout);
    // A version-change hand-over stopped this CLI on purpose: its exit is the
    // CONFIRMATION the hand-over waits for, not a crash. Counting it would
    // double-burn the crash budget and schedule a retry racing the hand-over's.
    if (expectedExitChildren.delete(child)) {
      log('cli_exit_expected_version_change', { code });
      return;
    }
    const s = supervisor.getState();
    if (!resultSeen) {
      supervisor.onLaunchFailure({
        reason: `console_cli_exited_before_result: code=${code ?? 'null'}`,
        nextAction: '查看 Companion 日志中的控制台输出，稍后从托盘重试。',
      });
      if (stderrTail.length > 0) log('cli_stderr_tail', { tail: stderrTail.slice(0, 800) });
      reflectSupervisorState();
      return;
    }
    if (s.kind === 'running' && s.mode === 'attached') {
      log('attached_cli_exited_expected', { code });
      return; // reused-mode CLI exits right after printing JSON — expected
    }
    const delay = supervisor.onServerExit(code);
    if (delay !== undefined) {
      log('server_exit_restart_scheduled', { code, delayMs: delay });
      scheduleRestartRetry(delay, 'server_exit');
    } else {
      log('server_exit_no_restart', { code });
      reflectSupervisorState();
    }
  });
}

let feedbackScope: ReturnType<LocalDraftScopeReader> = null;
const readFeedbackScope: LocalDraftScopeReader = () => {
  const current = supervisor.getState();
  const release = readActiveRecord();
  return current.kind === 'running' && current.mode === 'managed' && cliChild?.exitCode === null
    && release.ok && serverStartedRelease !== undefined && release.identity.releaseId === serverStartedRelease.releaseId
    && release.identity.generation === serverStartedRelease.generation ? feedbackScope : null;
};
const feedbackDraftWindow = createFeedbackDraftWindow(readFeedbackScope, (request) => {
  const current = readFeedbackScope();
  if (current === null || extDir === undefined) return Promise.resolve(null);
  const entry = resolvePdCliEntry(extDir);
  return entryFileVerdict(entry).ok ? sendFeedbackPrivate(entry, current.workspaceDir, request) : Promise.resolve(null);
});

function handleLaunchResult(parsed: ConsoleOpenResult): void {
  feedbackScope = null;
  if (parsed.status === 'started') {
    serverStartedVersion = readInstalledVersion();
    const record = readActiveRecord();
    serverStartedRelease = record.ok ? record.identity : undefined;
    if (!record.ok) log('release_baseline_unavailable', { stage: 'started', reason: record.reason });
    currentPort = parsed.port;
    // PRI-1012 P1 + PRI-1016: the hand-over completes only when the process
    // that just started was launched from the release the update chain
    // activated. The gate compares installation-authority identities — a
    // component version number cannot prove which release is live.
    const verdict = judgeVersionChangeLaunch(pendingTargetRelease?.releaseId, parsed, record.ok ? record.identity.releaseId : undefined);
    if (verdict.action === 'reject_version_mismatch') {
      log('version_change_rejected', { expected: verdict.expected, got: verdict.got });
      pendingTargetRelease = undefined;
      supervisor.onLaunchFailure({
        reason: 'console_version_mismatch',
        nextAction: '从托盘菜单再点一次「重启控制台服务」；如反复失败请查看 Companion 日志。',
      });
      reflectSupervisorState();
      return;
    }
    pendingTargetRelease = undefined;
    supervisor.onLaunchStarted({ url: parsed.url, port: parsed.port, serverPid: parsed.serverPid, startedVersion: serverStartedVersion });
    if (parsed.companionDraftStateDbPath && path.isAbsolute(parsed.companionDraftStateDbPath) && path.isAbsolute(parsed.workspaceDir)) {
      feedbackScope = { workspaceDir: parsed.workspaceDir, stateDbPath: parsed.companionDraftStateDbPath };
    }
    const after = supervisor.getState();
    log('console_started', {
      port: parsed.port,
      serverPid: parsed.serverPid,
      version: serverStartedVersion,
      // the release this process is attributed to — same source as the baseline
      // the watch compares against, so the two log lines can be reconciled (rc-6)
      releaseId: serverStartedRelease?.releaseId,
      generation: serverStartedRelease?.generation,
      mode: after.kind === 'running' ? after.mode : 'unknown',
      ownsProcess: supervisor.ownsProcess(),
    });
    // The workspace target the entry named (a configured workspace, or a host
    // app's explicit one) opens as that target's page — not as the instance's
    // base address, where the Owner would have to choose it again.
    void mainWindow?.loadURL(pageToOpen(parsed)).catch((err: unknown) => log('window_load_failed', { message: err instanceof Error ? err.message : String(err) }));
    startPolling(parsed);
  } else if (parsed.status === 'reused') {
    // PRI-1012 P1: an external/old Console reused on the same port is NOT the
    // new version. During a version_change hand-over keep waiting for the new
    // process instead of claiming the upgrade is done.
    currentPort = parsed.port;
    const verdict = judgeVersionChangeLaunch(pendingTargetRelease?.releaseId, parsed, undefined);
    if (verdict.action === 'keep_waiting_stale_reused') {
      log('version_change_reused_stale', { expected: pendingTargetRelease?.releaseId, port: verdict.port });
      reflectSupervisorState();
      return;
    }
    serverStartedVersion = readInstalledVersion();
    const record = readActiveRecord();
    serverStartedRelease = record.ok ? record.identity : undefined;
    if (!record.ok) log('release_baseline_unavailable', { stage: 'reused', reason: record.reason });
    supervisor.onLaunchReused(parsed.url, parsed.port);
    log('console_reused', {
      port: parsed.port,
      mode: 'attached',
      releaseId: serverStartedRelease?.releaseId,
      generation: serverStartedRelease?.generation,
    });
    // The workspace target the entry named (a configured workspace, or a host
    // app's explicit one) opens as that target's page — not as the instance's
    // base address, where the Owner would have to choose it again.
    void mainWindow?.loadURL(pageToOpen(parsed)).catch((err: unknown) => log('window_load_failed', { message: err instanceof Error ? err.message : String(err) }));
    startPolling(parsed);
  } else {
    pendingTargetRelease = undefined;
    supervisor.onLaunchFailure({ reason: parsed.reason ?? parsed.status, nextAction: parsed.nextAction });
    log('console_launch_failed', { status: parsed.status, reason: parsed.reason });
  }
  reflectSupervisorState();
}

function reflectSupervisorState(): void {
  feedbackDraftWindow.hideIfBindingChanged();
  const s = supervisor.getState();
  if (s.kind !== 'running') {
    ruleBinding = undefined;
    ruleNotices = undefined;
  }
  if (s.kind === 'degraded') {
    showDegradedPage(s.reason, s.detail, s.nextAction);
  }
  rebuildTrayMenu();
}

function restartFromTray(): boolean {
  stopServer();
  setTimeout(() => {
    if (quitting) return;
    if (!supervisor.start()) {
      log('console_restart_not_started', { state: supervisor.getState().kind });
      reflectSupervisorState();
      return;
    }
    spawnCli();
  }, 600);
  return true;
}

// ─── Polling: approvals + health + version watch + update check ─────────────

async function readNotice(url: string, headers?: Record<string, string>): Promise<NoticeReply> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8_000), redirect: 'error' });
    if (!res.ok) return {};
    return { body: await res.json(), ref: res.headers.get('x-pd-workspace-ref'), revision: res.headers.get('x-pd-binding-revision') };
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    return { refused: typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ECONNREFUSED' };
  }
}

async function fetchJson(url: string): Promise<unknown> {
  return (await readNotice(url)).body;
}

function startPolling(launch: ConsoleOpenResult): void {
  const running = supervisor.getState();
  ruleNotices = undefined;
  rulesPartial = false;
  const binding = bindNoticePolling(launch, readNotice, () =>
    !quitting && running.kind === 'running' && running.url === launch.url && running.port === launch.port
      && supervisor.getState() === running && ruleBinding === binding);
  ruleBinding = binding;
  if (pollTimer !== undefined) clearInterval(pollTimer);
  pollTimer = setInterval(() => void pollTick(binding), POLL_INTERVAL_MS);
  void pollTick(binding);
  if (updateTimer === undefined) {
    updateTimer = setInterval(() => void updateCheckTick(), UPDATE_CHECK_INTERVAL_MS);
    setTimeout(() => void updateCheckTick(), 15_000);
  }
}

function openNotice(binding: NonNullable<typeof ruleBinding>, notice: ScopedNotice): void {
  void binding.open(notice).then(url => {
    if (!url || binding !== ruleBinding) {
      log('notice_target_no_longer_pending_or_bound');
      tray?.displayBalloon({ title: '提醒已变化', content: '原工作区或待办已变化，未打开其他记录。' });
      return;
    }
    void mainWindow?.loadURL(url).catch(() => log('notice_navigation_failed'));
    showWindow();
  }).catch(() => log('notice_navigation_failed'));
}

async function pollTick(binding: NonNullable<typeof ruleBinding>): Promise<void> {
  if (binding !== ruleBinding) return;
  // Release monitoring and transport liveness do not depend on a business snapshot.
  watchInstalledRelease();
  await binding.poll((items, scope) => {
    const result = acceptReadings({ state, readings: items, scope, save: saveState });
    ({ state } = result);
    ruleNotices = result.currentRules;
    rulesPartial = result.partialRules;
    rebuildTrayMenu();
    if (result.failed) {
      log('notice_baseline_not_saved', { mayRepeat: true });
      return;
    }
    for (const notice of result.fresh) {
      if (notice.kind === 'approval') {
        notifyApprovals(notice, () => openNotice(binding, notice));
      } else if (notice.kind === 'disposition') {
        if (!Notification.isSupported()) continue;
        const notification = new Notification({
          title: notice.disposition.ownerAction?.label ?? '有待你确认的原则建议',
          body: notice.disposition.nextAction,
        });
        notification.on('click', () => openNotice(binding, notice));
        notification.on('failed', () => log('disposition_notification_failed'));
        notification.show();
      } else {
        const popup = rulePopup([notice.rule], state.ruleNotifications, Notification.isSupported());
        if (!popup) continue;
        const notification = new Notification(popup.options);
        notification.on('click', () => openNotice(binding, notice));
        notification.on('failed', () => log('rule_notification_failed'));
        notification.show();
      }
    }
  }, refused => {
    consecutivePollFailures = refused ? consecutivePollFailures + 1 : 0;
    const s = supervisor.getState();
    if (s.kind === 'running' && s.mode === 'attached' && consecutivePollFailures >= CONSECUTIVE_POLL_FAILURES_BEFORE_RESTART) {
      const delay = supervisor.onServerExit(null);
      if (delay !== undefined) scheduleRestartRetry(delay, 'attached_server_lost');
    }
  }, () => { ruleNotices = undefined; rulesPartial = false; rebuildTrayMenu(); }).catch(() => log('notice_poll_unavailable'));
}

/**
 * Hand the managed Console over to the release the update chain activated
 * (PRI-1016). The decision reads `~/.pd/active.json` — the installation
 * authority — not the plugin component version: a release can lay new
 * console/core code without bumping that package, and the authority is also
 * what moves back on a rollback. `release-watch.ts` owns the decision; this is
 * the production wiring and the executor (the existing restart ladder).
 */
function watchInstalledRelease(): void {
  const s = supervisor.getState();
  if (s.kind !== 'running') return;
  const decision = judgeReleaseWatch({
    read: readActiveRecord(),
    started: serverStartedRelease,
    mode: s.mode,
  });
  switch (decision.action) {
    case 'no_change':
      lastAuthorityWatchReason = undefined;
      return;
    case 'authority_unavailable':
      // Fail closed: no restart, and no silent fallback to the component
      // marker. Report once per reason change, not every poll tick (rc-9).
      if (decision.reason !== lastAuthorityWatchReason) {
        lastAuthorityWatchReason = decision.reason;
        log('release_watch_unavailable', {
          reason: decision.reason,
          nextAction: '确认 ~/.pd/active.json 存在且是更新链写出的记录；随后从托盘「重启控制台服务」重新登记基线。',
        });
      }
      return;
    case 'no_baseline':
      // The running process cannot be attributed to a release, so it is never
      // killed on a guess. The recovery is explicit: the next launch records a
      // baseline (handleLaunchResult reads the authority on both paths).
      if (lastAuthorityWatchReason !== 'no_baseline') {
        lastAuthorityWatchReason = 'no_baseline';
        log('release_watch_unavailable', {
          reason: 'no_baseline',
          nextAction: '从托盘「重启控制台服务」；重启后基线会重新登记，看门狗恢复自动交接。',
        });
      }
      return;
    case 'attached_no_action':
      log('version_change_attached_no_action', {
        from: decision.from.releaseId,
        to: decision.to.releaseId,
        fromVersion: decision.from.productVersion,
        toVersion: decision.to.productVersion,
      });
      return;
    case 'restart': {
      // npm-layer update applied from the console UI — stop the OLD server,
      // confirm it has exited, then respawn the NEW release. The authority
      // record alone is not proof a new process is running.
      log('version_change_restart', {
        from: decision.from.releaseId,
        to: decision.to.releaseId,
        fromGeneration: decision.from.generation,
        toGeneration: decision.to.generation,
        fromVersion: decision.from.productVersion,
        toVersion: decision.to.productVersion,
      });
      lastAuthorityWatchReason = undefined;
      // Snapshot the OWNERSHIP evidence while the machine still says
      // `running` — after onServerExit(null) the state is `restarting`, and a
      // snapshot taken there returned no handle, silently skipped the kill and
      // left the old Console on the port (the PRI-1012 P1 defect).
      const handle = ownedManagedHandle(s, supervisor.ownsProcess(), cliChild?.pid);
      const oldChild = cliChild;
      const delay = supervisor.onServerExit(null);
      if (delay === undefined) return;
      pendingTargetRelease = decision.to;
      const stopOld = handle === undefined
        ? Promise.resolve(false)
        : killManagedServerAndConfirm(handle).then((confirmed) => {
            log('version_change_old_server_stopped', { serverPid: handle.serverPid, confirmed });
            return confirmed;
          });
      void stopOld.then(() => {
        if (quitting) return;
        const now = supervisor.getState();
        // The state machine may have moved on (quit / crash-loop / manual stop);
        // only reschedule when we are still waiting to restart.
        if (now.kind !== 'restarting') return;
        scheduleRestartRetry(delay, 'version_change');
      });
      if (oldChild !== undefined) expectedExitChildren.add(oldChild);
      return;
    }
  }
}

function notifyApprovals(notice: Extract<ScopedNotice, { kind: 'approval' }>, open: () => void): void {
  const newCount = notice.ids.length;
  const pendingTotal = notice.count;
  if (!Notification.isSupported()) {
    log('notification_unsupported');
    return;
  }
  const notification = new Notification({
    title: 'PD 有新的待审批项',
    body: notice.countOnly ? `当前共有 ${pendingTotal} 条待处理，超过逐条提醒上限。点击查看。` : `新增 ${newCount} 条待审批，当前共 ${pendingTotal} 条待处理。点击查看。`,
    icon: nativeImage.createFromPath(iconPath()),
  });
  notification.on('click', open);
  notification.show();
  log('notified_approvals', { newCount, pendingTotal });
}

async function updateCheckTick(): Promise<void> {
  const s = supervisor.getState();
  if (s.kind !== 'running' || currentPort === undefined) return;
  const body = await fetchJson(`http://127.0.0.1:${currentPort}/api/update/check`);
  if (body === undefined) return;
  const info = parseUpdateCheckResponse(body);
  if (info === undefined) {
    log('update_check_response_invalid');
    return;
  }
  if (!shouldNotifyUpdate(state.notifiedUpdateVersions, info)) return;
  if (info.latestVersion === undefined) return;
  state = markUpdateNotified(state, info.latestVersion);
  saveState();
  if (!Notification.isSupported()) return;
  const notification = new Notification({
    title: 'PD 有新版本可用',
    body: `新版本 v${info.latestVersion} 已发布。点击前往更新页。`,
    icon: nativeImage.createFromPath(iconPath()),
  });
  notification.on('click', () => showWindow('#/update'));
  notification.show();
  log('notified_update', { version: info.latestVersion });
}

// ─── Tray ────────────────────────────────────────────────────────────────────

function rebuildTrayMenu(): void {
  if (tray === undefined) return;
  const s = supervisor.getState();
  const supervisorLabel =
    s.kind === 'running'
      ? s.mode === 'managed' ? `控制台运行中（端口 ${s.port}）` : `控制台已连接·外部实例（端口 ${s.port}）`
      : s.kind === 'restarting' && s.reason.startsWith(ENTRY_PENDING_REASON_PREFIX)
        // Waiting on the update chain to lay the files is not "starting" and not
        // a crash backoff — the Owner must be able to tell them apart (rc-9).
        ? '等待 PD 更新完成…'
        : s.kind === 'starting' || s.kind === 'restarting'
          ? '控制台启动中…'
          : '控制台未运行';
  const binding = ruleBinding;
  const notices = ruleNotices;
  const attentionLabel = rulesPartial ? `部分规则提醒不可读（已读 ${notices?.length ?? 0} 条）` : !notices ? '规则提醒暂不可用，请查看控制台'
    : notices.length ? `规则提醒待查看（${notices.length}）` : '暂无规则提醒';
  tray.setToolTip(`PD Companion — ${supervisorLabel} · ${attentionLabel}`);
  const autoStart = app.getLoginItemSettings().openAtLogin;
  const template: MenuItemConstructorOptions[] = [
    { label: '打开控制台', click: () => showWindow() },
    {
      label: attentionLabel,
      enabled: Boolean(binding && notices?.length),
      submenu: binding && notices?.length ? notices.map((notice, index) => ({
        label: notice.kind === 'rule' ? notice.rule.title : `查看规则提醒 ${index + 1}`,
        click: () => openNotice(binding, notice),
      })) : undefined,
    },
    {
      label: Notification.isSupported() ? '规则生效时显示系统提示' : '系统提示不可用，请查看托盘',
      type: 'checkbox',
      enabled: Notification.isSupported(),
      checked: state.ruleNotifications !== false,
      click: menuItem => {
        const previous = state;
        state = { ...state, ruleNotifications: menuItem.checked };
        if (!saveState()) state = previous;
        rebuildTrayMenu();
      },
    },
    { label: '记一条反馈', click: () => { void feedbackDraftWindow.open(); } },
    { label: '重启控制台服务', enabled: supervisor.canRestart(), click: () => restartFromTray() },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: autoStart,
      click: (menuItem) => {
        app.setLoginItemSettings({ openAtLogin: menuItem.checked });
        log('autostart_toggled', { enabled: menuItem.checked });
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray(): void {
  const image = nativeImage.createFromPath(iconPath());
  try {
    tray = new Tray(image);
    tray.on('double-click', () => showWindow());
    rebuildTrayMenu();
  } catch {
    tray = undefined;
    log('tray_unavailable');
  }
}

// ─── App lifecycle ───────────────────────────────────────────────────────────

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.setAppUserModelId(APP_USER_MODEL_ID);

  app.whenReady().then(() => {
    const userData = app.getPath('userData');
    fs.mkdirSync(path.join(userData, 'logs'), { recursive: true });
    logFilePath = path.join(userData, 'logs', 'companion-main.log');
    stateFilePath = path.join(userData, 'companion-state.json');
     loadState();

    // Locked decision #5: autostart defaults ON, announced on first run.
    if (!state.firstRunNoticeShown) {
      app.setLoginItemSettings({ openAtLogin: true });
      log('autostart_enabled_first_run');
    }

    createWindow();
    createTray();
    startSupervision();

    log('companion_started', { version: app.getVersion() });
  });

  app.on('before-quit', () => {
    quitting = true;
    stopServer();
    if (pollTimer !== undefined) clearInterval(pollTimer);
    if (updateTimer !== undefined) clearInterval(updateTimer);
    saveState();
    log('companion_quit');
  });

  app.on('window-all-closed', () => {
    // resident companion: keep running in tray
  });
}
