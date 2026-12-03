import * as path from 'path';
import { detectWorkspace } from '../utils/env.js';
import { type InstallOptions } from '../prompts.js';
import { getCodexHomeDir, getPdRuntimeDir, type ComponentStatus, type VerificationResult } from '../mvp-config.js';
import { getHostInstallers, type HostSelection } from '../installers/index.js';
import { readCanonicalRuntimeCohort, readInstalledRuntimeCohort, resolvePluginDataRoot } from '../installers/codex-host-installer.js';
import { findForeignWorkspaceOwner } from '../utils/host-workspace-ownership.js';
import { type HostInstallContext, type HostInstallResult } from '@principles/core/host';
import { resolvePdHome } from '@principles/install-layout';
import { type ServiceHostSchedulerOutcome } from '../service-host-bridge.js';
import type { ServiceHostProvisioningReport } from './manifest-and-hosts.js';
import type { InstallJournalRecord } from './journal.js';

/**
 * PRI-1249: one host's non-fatal warnings, keyed by the host they belong to.
 * Flattening happens here (not in the CLI projection) so the same structure
 * serves the human log and `--json`.
 */
export interface HostWarningRecord {
  hostId: string;
  warnings: string[];
}

/**
 * Collect every non-empty `warnings` array from the hosts this run touched —
 * the requested host AND the sibling refresh results. The refresh set matters:
 * it is exactly the path that used to leave WorkBuddy silently un-rebound.
 */
export function collectHostWarnings(results: readonly HostInstallResult[]): HostWarningRecord[] {
  const records: HostWarningRecord[] = [];
  for (const result of results) {
    const warnings = (result.warnings ?? []).filter((warning) => warning.trim().length > 0);
    if (warnings.length > 0) records.push({ hostId: result.hostId, warnings });
  }
  return records;
}

export interface InstallResult {
  success: boolean;
  workspaceDir: string;
  configYamlPath: string;
  templatesCount: number;
  components: ComponentStatus;
  verification: VerificationResult;
  enabledChannels: string[];
  nextAction: string;
  reason?: string;
  component?: string;
  dependency?: string;
  error?: string;
  /** Task 8: URL the browser was opened to when the installer auto-launched the
   * console via `pd console open`. Undefined when auto-launch was skipped or failed. */
  consoleUrl?: string;
  /** ADR-0020 §2.3: Host-side install results (one per HostInstaller). */
  hostResults?: HostInstallResult[];
  /**
   * Sibling-host refresh results produced after the shared runtime was
   * replaced. Separate from requested-host results because these are upgrade
   * convergence facts: a failure here means an existing host binding may be
   * stale even when the requested install target succeeded. Machine consumers
   * must not have to parse human hostSummary prose to detect that state.
   */
  hostRefreshResults?: HostInstallResult[];
  /**
   * PRI-1249: every host warning this run produced (requested host AND the
   * sibling hosts refreshed against the new shared runtime), flattened so a
   * machine consumer can see a degradation that still ended in success.
   * `--json` silences `logger.warn`, so this field is the only durable copy of
   * those warnings in that mode (rc-9: a degrade never becomes invisible).
   * Present ONLY when non-empty.
   */
  hostWarnings?: HostWarningRecord[];
  /** UPDATE CHAIN (2026-11-11): one line per host this run actually touched,
   *  naming the runtime it now resolves. Derived, never persisted. */
  hostSummary?: string[];
  /**
   * Marketplace contract (2026-11-07): host results that ended in a manual
   * operator step (e.g. the Codex Marketplace install) — present ONLY when
   * non-empty. The aggregate result is then NOT success (explicit partial
   * completion, non-zero exit); the runtime itself stays installed and usable.
   */
  manualActions?: HostInstallResult[];
  /** ADR-0024 D-2 (PRI-664): transaction journal record for this install.
   * Undefined when the mutation never began (pre-mutation refusal/throw). */
  journal?: InstallJournalRecord;
  /** PRI-726: degraded-success notice — the payload committed but the OpenClaw
   * gateway did not come back up. Present ONLY on success results (a failed
   * install reports its own error/nextAction); ReleaseManager.apply propagates
   * it verbatim to the Console `gatewayNotice` contract (PRI-723 legacy path
   * parity). */
  gatewayNotice?: string;
  /**
   * 5B: ACTIVE rules the upgrade compatibility check could not read. Present
   * ONLY when non-empty. `success` is NOT affected — the install completed,
   * but those rules' compatibility is unverified (see the printed block).
   * Carried here so `--json`/quiet mode is not the only blind path.
   */
  compatibilityWarnings?: string[];
  /**
   * §8.5 (Devin review Round 3): legacy backup-migration entries that were
   * NOT migrated (locked entries, relative-symlink entries that would change
   * meaning). One structured record each — name, source path, reason, and the
   * operator next action — so `--json` consumers see the preserved originals
   * instead of only a logger.warn they can never read. Present ONLY when
   * non-empty; `success` is NOT affected (migration is best-effort by design).
   */
  legacyBackupMigrationFailures?: LegacyBackupMigrationFailure[];
  /**
   * PRI-1278 Phase 5: the background-execution outcome of this install —
   * scheduler registration/enablement and (fresh installs only) the workspace
   * ownership handover with its first managed cycle. Present on committed
   * installs; `--json` consumers rely on it because `logger.info` is silenced.
   */
  serviceHost?: ServiceHostInstallOutcome;
  /** PRI-1278 Phase 5: the host ADAPTER this run installed ('none' = Service-Host-only). */
  hostAdapter?: HostSelection;
}

/** PRI-1278 Phase 5: everything the installer knows about the background owner. */
export interface ServiceHostInstallOutcome {
  readonly freshInstall: boolean;
  readonly scheduler: ServiceHostSchedulerOutcome;
  readonly provisioning: ServiceHostProvisioningReport | null;
  readonly nextAction: string;
}

/** One structured legacy-backup migration failure (§8.5 / InstallResult). */
export interface LegacyBackupMigrationFailure {
  /** Entry name under the legacy root (as reported in LegacyBackupMigrationResult). */
  readonly name: string;
  /** Absolute source path that was preserved in place. */
  readonly source: string;
  /** Why the entry was not migrated (lock error, relative symlink, ...). */
  readonly reason: string;
  /** What the operator should do with the preserved original. */
  readonly nextAction: string;
}

/**
 * Marketplace contract (2026-11-07): partition host installer results into
 * REAL failures and pending MANUAL actions (e.g. the Codex Marketplace
 * install). A real failure aborts the install transaction (atomic rollback);
 * a manual action is an explicit partial completion — it must NOT trigger the
 * other hosts' rollback (the OpenClaw `--host all` defect), but it does make
 * the aggregate result non-successful with a non-zero exit code so automation
 * cannot mistake partial for complete. Pure: unit-testable without I/O.
 */
export function partitionHostInstallResults(
  results: readonly HostInstallResult[],
): { failures: HostInstallResult[]; manualActions: HostInstallResult[] } {
  const failures: HostInstallResult[] = [];
  const manualActions: HostInstallResult[] = [];
  for (const result of results) {
    if (result.success) continue;
    if (result.manualActionRequired === true) manualActions.push(result);
    else failures.push(result);
  }
  return { failures, manualActions };
}

/**
 * UPDATE CHAIN (2026-11-11): the Owner-visible install summary. Every host
 * this run actually touched gets one line naming the runtime it now resolves,
 * so covering an already-installed host can never happen silently.
 *
 * The two runtime layouts are different authorities, not interchangeable
 * views: the shared canonical runtime is `<dir>/<component>/package.json`,
 * while Codex's PLUGIN_DATA copy is `<dir>/node_modules/<pkg>/package.json`.
 * Reading the canonical dir with the PLUGIN_DATA reader made every
 * OpenClaw/WorkBuddy line print "runtime not verified".
 *
 * Derived from the existing host results plus the installed runtime dirs —
 * never persisted, never a second install-state authority.
 */
export function summarizeTouchedHosts(
  results: readonly HostInstallResult[],
  deps: { canonicalRuntimeDir?: string; codexRuntimeDir?: string; codexRuntimeReadable?: boolean } = {},
): string[] {
  const canonical = readCanonicalRuntimeCohort(deps.canonicalRuntimeDir ?? getPdRuntimeDir());
  const codexHome = getCodexHomeDir();
  // `resolvePluginDataRoot` returns the PLUGIN DATA ROOT; the installed cohort
  // lives one level below it in `runtime/`. Appending `node_modules` to the
  // root read a directory that never exists, so an install that had just
  // refreshed Codex to the payload pin still printed "runtime not verified".
  const pluginDataRoot = resolvePluginDataRoot(codexHome, 'principles');
  const codexRuntimeDir = deps.codexRuntimeDir
    ?? (pluginDataRoot === undefined ? undefined : path.join(pluginDataRoot, 'runtime'));
  const codex = deps.codexRuntimeReadable === false || codexRuntimeDir === undefined
    ? undefined
    : readInstalledRuntimeCohort(codexRuntimeDir);
  return results.map((host) => {
    if (!host.success) {
      return `Host "${host.hostId}" — not updated: ${host.reason ?? 'unknown failure'}`;
    }
    const cohort = host.hostId === 'codex' ? codex : canonical;
    const version = cohort
      ? `core@${cohort.core}, codex-adapter@${cohort.codexAdapter}, host-runtime@${cohort.hostRuntime}, mcp@${cohort.mcpServer}`
      : 'runtime not verified';
    return `Host "${host.hostId}" — ${version} (${host.configAction ?? 'updated'})`;
  });
}

/**
 * ADR-0020 §2.3: Run host installers for the selected HostTarget.
 *
 * Iterates the concrete HostInstaller instances returned by getHostInstallers()
 * and calls install() on each. Returns an array of results — one per host.
 *
 * rc-9: failures in one host do NOT abort the other (e.g. if Codex adapter
 * is missing, OpenClaw install still succeeds). Each result includes a
 * structured reason + nextAction.
 */
/**
 * PRI-1247: the Codex host must never inherit the OpenClaw-oriented workspace
 * when the operator did not explicitly choose one. Under `--host all` the
 * shared context carries the OpenClaw workspace, so Codex resolves its OWN
 * default here (an explicit --workspace still wins for every host).
 *
 * PRI-1247 reopen: "explicit wins" was itself the incident vector — a generic
 * non-interactive install can pass the OpenClaw DETECTION result (env
 * PD_WORKSPACE_DIR → a formally declared OpenClaw workspace) as an explicit
 * --workspace. An explicit workspace another host OWNS (default tree, formal
 * `principles-disciple.json` declaration, or payload binding) is never
 * selected for Codex: Codex falls back to its OWN workspace and the caller
 * surfaces the structured note. A custom workspace owned by nobody stays
 * legal.
 */
export function resolveCodexHostWorkspace(
  options: InstallOptions,
  notes: string[] = [],
): string {
  const explicit = path.resolve(options.workspaceDir);
  // Directory SOURCES are the #2699 PD-Home authority (resolvePdHome — the
  // same HOME-first resolver every other consumer uses). This check adds
  // ownership VERDICT semantics (declarations, payload bindings, canonical
  // identity, multi-owner report), never a second layout source.
  const homePaths = resolvePdHome({ env: { ...process.env } });
  if (!homePaths.ok) {
    throw new Error(
      `PD home resolution refused (${homePaths.reason}): ${homePaths.message} Next action: ${homePaths.nextAction}`,
    );
  }
  const foreign = findForeignWorkspaceOwner('codex', explicit, {
    homeDir: homePaths.homeDir,
    codexHome: homePaths.codexHome,
    openclawHome: homePaths.openclawHome,
    platform: process.platform,
  });
  if (foreign.owners.length === 0) return explicit;
  const own = detectWorkspace({ host: 'codex' }).detectedPath;
  notes.push(
    `workspace "${explicit}" is ${foreign.owners.join('+')}'s ${foreign.via === 'host_declaration' ? 'declared' : 'owned'} PD workspace; Codex uses its own "${own}" instead (PRI-1247)`,
  );
  return own;
}

/**
 * PRI-1247 review round (2026-11-18): redirect detection and workspace
 * MATERIALIZATION are one decision — every Codex default this installer
 * selects on the user's behalf must EXIST before the binding is written (the
 * launcher refuses `binding_workspace_missing`, and the installer's own
 * binding health check would then report a manual-action failure). The old
 * inline condition covered only `--host all` non-explicit; an explicit
 * install run against another host's workspace redirects to Codex's own
 * default too, and that target may not exist yet. The user's EXPLICIT
 * non-foreign workspace is never created here — it is theirs.
 *
 * Injected `ensureDir`/`resolve` keep this honestly unit-testable without
 * driving the whole install flow.
 */
export async function materializeCodexWorkspace(
  options: Pick<InstallOptions, 'workspaceDir'>,
  io: {
    readonly resolve: (options: Pick<InstallOptions, 'workspaceDir'>, notes: string[]) => string;
    readonly ensureDir: (dir: string) => Promise<void>;
    readonly warn: (message: string) => void;
  },
): Promise<{ readonly codexWorkspaceDir: string; readonly redirected: boolean }> {
  const notes: string[] = [];
  const codexWorkspaceDir = io.resolve(options, notes);
  for (const note of notes) {
    io.warn(`[codex] ${note}`);
  }
  const redirected = codexWorkspaceDir !== path.resolve(options.workspaceDir);
  if (redirected) {
    await io.ensureDir(codexWorkspaceDir);
  }
  return { codexWorkspaceDir, redirected };
}

export async function runHostInstallers(
  host: HostSelection,
  ctx: HostInstallContext,
  overrides: { readonly codexWorkspaceDir?: string; readonly codexWorkspaceError?: string } = {},
): Promise<HostInstallResult[]> {
  // Service-Host-only install: no host adapter exists, so no host installer
  // runs. This is a first-class mode, not an error — never fabricate one.
  if (host === 'none') return [];
  const installers = getHostInstallers(host);
  const results: HostInstallResult[] = [];
  for (const installer of installers) {
    try {
      // A failed Codex workspace materialization is Codex's own install or
      // refresh failure — never the whole transaction's (review 2026-11-18):
      // installing anyway would bind the explicit workspace the redirect just
      // refused as foreign, or a path that does not exist.
      if (installer.hostId === 'codex' && overrides.codexWorkspaceError !== undefined) {
        results.push({
          success: false,
          hostId: installer.hostId,
          configAction: 'skipped',
          reason: `Workspace materialization failed: ${overrides.codexWorkspaceError}`,
          nextAction: 'Make the Codex workspace parent writable (or point CODEX_HOME at a writable directory), then re-run: npx create-principles-disciple install --host codex',
        });
        continue;
      }
      const installerCtx = installer.hostId === 'codex' && overrides.codexWorkspaceDir !== undefined
        ? { ...ctx, workspaceDir: overrides.codexWorkspaceDir }
        : ctx;
      const result = await installer.install(installerCtx);
      // OpenClaw uses the context workspace directly; Codex may have been
      // redirected by materialization. Record that actual target instead of
      // forcing the CLI summary to rediscover it. WorkBuddy owns a separate
      // governance workspace resolution and is not blindly annotated here.
      const contextWorkspace = installer.hostId === 'openclaw' || installer.hostId === 'codex'
        ? installerCtx.workspaceDir
        : undefined;
      results.push({
        ...result,
        ...(result.workspaceDir === undefined && contextWorkspace !== undefined ? { workspaceDir: contextWorkspace } : {}),
      });
    } catch (err) {
      // rc-9: never silently swallow — record as failure with reason.
      results.push({
        success: false,
        hostId: installer.hostId,
        configAction: 'skipped',
        reason: `Installer threw: ${err instanceof Error ? err.message : String(err)}`,
        nextAction: `Check ${installer.hostId} host configuration and re-run: npx create-principles-disciple install --host ${installer.hostId}`,
      });
    }
  }
  return results;
}

export interface InstallRunMode {
  /** Suppress human output (spinner / progress). True under --json. */
  quiet?: boolean;
  /** No interactive prompts. True under --yes / --non-interactive / --json. */
  nonInteractive?: boolean;
  /**
   * Narration for a quiet run that someone is watching through another
   * surface (the detached update executor feeds it to the Console's progress
   * view): every installer step with the same weighted completion the spinner
   * would print. Consulted only when `quiet` — a terminal shows its own line.
   */
  onProgress?: (progress: { readonly message: string; readonly percent: number | null }) => void;
  /**
   * Start the Console once the install has succeeded. The default keeps the
   * first-install behavior (the console opens in the browser, on the welcome
   * page). An update turns it off: the Owner is already looking at a console,
   * which becomes the new release by handing itself over — a second console
   * would only leave the first one serving the old version from the old tab.
   * With no console running, the result says how to start one.
   */
  launchConsole?: boolean;
}
