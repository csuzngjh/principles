import { existsSync, statSync } from 'fs';
import fse from 'fs-extra';
import * as path from 'path';
import { execFileSync, type ChildProcess } from 'child_process';
import { logger } from '../utils/logger.js';
import { type InstallOptions } from '../prompts.js';
import { readEnabledChannelsFromConfigYaml, getPdDir, getPdRuntimeDir, getPluginExtDir, getInstalledPdCliDir, getInstalledBinDir, getInstalledConsoleDir, getHomeDir, getCodexHomeDir, type ComponentStatus, type VerificationResult } from '../mvp-config.js';
import { type HostInstallContext, type HostInstallResult } from '@principles/core/host';
import type { WorkBuddyHostInstaller } from '../installers/workbuddy-host-installer.js';
import { detectOpenClawMainWorkspaceDivergence } from '../utils/workspace-divergence.js';
import { reconcileServiceHostScheduler } from '../service-host-bridge.js';
import { readAllPendingProvisioning, type OpenClawGatewayQuiesce, type PendingProvisioningMarker } from '../service-host-provisioning.js';
import { resolvePdHomePaths } from '../update/install-layout.js';
import { provisionBootstrapTrustRoot, TrustRootValidationError } from '../update/trust-root-provisioning.js';
import { findRecoveryPendingTransactionIds, writeRecoveryResolution } from '../update/transaction-journal.js';
import { resolveProvisioningTargets, readManifestWorkspacesForProvisioning, mergeInstallManifestWorkspacesFor, writeInstallManifest, commitInstallerActiveRecord, persistReleaseMetadataSource } from './manifest-and-hosts.js';
import type { UpgradeHostPlan } from './manifest-and-hosts.js';
import { activeHostTarget, installsOpenClaw } from './host-target.js';
import { RUNTIME_CHAIN_VERIFICATION_TIMEOUT_MS } from './primitives.js';
import { resolveBootstrapExecutorSourceDir, deliverBootstrapExecutor } from './bootstrap-and-repair.js';
import { installBundledLayoutPackage, installLayoutDependencies } from './payload-dependencies.js';
import { updateProgress } from './progress.js';
import type { ProgressSurface } from './progress.js';
import { retainSupersededBackup } from './backup-and-rollback.js';
import { installPluginToStaging, installPluginDependencies, syncPdCli, verifyPdCliShim } from './plugin-and-shim-deployment.js';
import type { GlobalPdShimResult } from './plugin-and-shim-deployment.js';
import { installBundledReleaseManagerPackage, installReleaseManagerDependencies, verifyReleaseManagerAuthorityImports, installConsole, getInstalledMcpServerDir, installBundledMcpServer, installBundledCore, installBundledHostRuntime, installBundledCodexAdapter, ensureComponentFileDependencyLinks, ensurePdCliResolution, ensureConsoleResolution, ensureCodexAdapterResolution, ensureHostRuntimeResolution, ensureReleaseManagerResolution, installBundledWorkbuddyAdapter, ensureWorkbuddyAdapterResolution, reconcilePluginCoreCanonicalJunction, ensureCoreDependency, installCoreDependencies, installHostRuntimeDependencies, installPdCliDependencies, installConsoleDependencies, installMcpServerDependencies } from './bundled-components.js';
import { CONSOLE_PORT_MAX_RETRIES, ConsoleVerifyError, verifyConsole, resolveConsoleWorkspaceDir, autoLaunchConsole } from './console-verification.js';
import type { ChildJoinResult } from './console-verification.js';
import { copyCoreTemplates, copyPrinciplesLayer, generateConfigYamlConfig } from './workspace-templates.js';
import { ensureOpenClawWorkspaceDeclaration } from './workspace-declaration.js';
import { resolveExistingHostWorkspaceForRefresh, provisionServiceHostInstallTargets, probeOpenClawGatewayQuiesceForMigration } from './workspace-binding.js';
import { collectHostWarnings, partitionHostInstallResults, summarizeTouchedHosts, resolveCodexHostWorkspace, materializeCodexWorkspace, runHostInstallers } from './host-orchestration.js';
import type { InstallResult, ServiceHostInstallOutcome, LegacyBackupMigrationFailure, InstallRunMode } from './host-orchestration.js';
import { journalInstallerTransitionDegrading, installerJournalRecord } from './journal.js';
import type { InstallerJournal } from './journal.js';
import { buildPostInstallGuidance } from '../install-summary.js';
import { readCanonicalRuntimeCohort, readPinnedRuntimeCohort, readInstalledRuntimeCohort, cohortsEqual, resolvePluginDataRoot } from '../installers/codex-host-installer.js';

function runtimeInitFailure(error: unknown): string {
  if (error && typeof error === 'object') {
    const stdout: unknown = Reflect.get(error, 'stdout');
    if (typeof stdout === 'string' || Buffer.isBuffer(stdout)) {
      try {
        const parsed: unknown = JSON.parse(stdout.toString());
        if (parsed && typeof parsed === 'object') {
          const reason: unknown = Reflect.get(parsed, 'reason');
          if (typeof reason === 'string') {
            return reason.slice(0, 1000);
          }
        }
      } catch { /* Fall back to the child-process diagnostic. */ }
    }
    const stderr: unknown = Reflect.get(error, 'stderr');
    if ((typeof stderr === 'string' || Buffer.isBuffer(stderr)) && stderr.toString().trim()) return stderr.toString().trim().slice(0,1000);
  }
  return error instanceof Error ? error.message : String(error);
}

export interface InstallDeploymentRunState {
  consoleProcess: ChildProcess | null;
  unconfirmedProbeChildren: ChildProcess[];
  mutationStarted: boolean;
  globalShimRecord: GlobalPdShimResult | null;
  ledgerRuntimeCommitted?: boolean;
}

export interface InstallRuntimeDeploymentContext {
  options: InstallOptions;
  pluginDir: string;
  spinner: ProgressSurface | null;
  stepIndex: number;
  journal: InstallerJournal;
  backupDir: string | null;
  runtimeBackupDir: string | null;
  installManifestHosts: string[];
  hostPlan: UpgradeHostPlan;
  openClawRefreshBinding?: ReturnType<typeof resolveExistingHostWorkspaceForRefresh>;
  freshInstallRun: boolean;
  legacyBackupMigrationFailures: LegacyBackupMigrationFailure[] | undefined;
  quiet: boolean;
  mode: InstallRunMode;
  openClawGatewayQuiesce: OpenClawGatewayQuiesce;
  components: ComponentStatus;
  verification: VerificationResult;
  runState: InstallDeploymentRunState;
  killConsoleChild: () => Promise<ChildJoinResult | null>;
  ledgerMaintenance?: { hosts: readonly string[]; stageSchema(): Promise<void>; markCommitIntent(): void; beforeCommit(): Promise<void>; afterCommit(): Promise<void> };
}

export async function executeInstallRuntimeDeployment(context: InstallRuntimeDeploymentContext): Promise<InstallResult> {
  const {
    options,
    pluginDir,
    spinner,
    journal,
    backupDir,
    runtimeBackupDir,
    installManifestHosts,
    hostPlan,
    freshInstallRun,
    legacyBackupMigrationFailures,
    mode,
    openClawGatewayQuiesce,
    components,
    verification,
    runState,
    killConsoleChild,
  } = context;
  let {stepIndex} = context;

  // CP-6: from here on the run deploys runtime components. When there is no
  // pre-existing install (no backup), a later failure must clean them up —
  // the old code claimed "No changes were made" while ~/.pd/runtime was
  // already on disk (install-upgrade investigation 2026-09-05, E-003).
  runState.mutationStarted = true;

  if (spinner) updateProgress(spinner, stepIndex, 'Installing bundled @principles/core...');
  installBundledCore(pluginDir);
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Validating bundled core dependencies...');
  await installCoreDependencies();
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Installing bundled @principles/host-runtime...');
  installBundledHostRuntime(pluginDir);
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Validating bundled host runtime dependencies...');
  await installHostRuntimeDependencies();
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Installing bundled @principles/codex-adapter...');
  installBundledCodexAdapter(pluginDir);
  stepIndex++;

  installBundledLayoutPackage(pluginDir);
  await installLayoutDependencies();
  // PRI-1145: host-runtime declares file:../core + file:../install-layout.
  // Both siblings are deployed above, so its physical nested copies are
  // corrected here — same contract as the adapters below.
  ensureHostRuntimeResolution();
  // PRI-711: the adapter's own file: deps must resolve or pd-cli's eager
  // import graph crashes on every command. Runs only once ALL adapter
  // siblings exist — the manifest declares file:../core, file:../host-runtime
  // AND file:../install-layout, and install-layout lands just above.
  ensureCodexAdapterResolution();

  // WorkBuddy third host (SPEC workbuddy-host-adapter §5 build/delivery
  // face): the adapter payload refreshes on every runtime deployment like
  // its codex sibling — updates rewrite the dir and its resolution links,
  // while WorkBuddy plugin registration and governance data are owned by
  // the host installer and preserved. Absence of the payload in older
  // installer builds is an observable skip, not a failure.
  installBundledWorkbuddyAdapter(pluginDir);
  ensureWorkbuddyAdapterResolution();

  // Gate 4 (PRI-1071): the shared MCP server refreshes with the runtime so
  // the host launchers' bindings always point at the current canonical
  // entry. Older installer payloads skip observably (the launchers fail
  // closed at start with the honest missing-entry state).
  const mcpServerInstalled = installBundledMcpServer(pluginDir);
  if (mcpServerInstalled) {
    ensureComponentFileDependencyLinks(getInstalledMcpServerDir(), 'pd-mcp-server');
    // The npm-distributed payload ships only dist/ + package.json, and the
    // MCP server keeps @modelcontextprotocol/server + zod as registry deps
    // (unlike the file:-linked siblings). Without this pass the launcher
    // starts an entry whose imports cannot resolve.
    await installMcpServerDependencies();
  }

  if (spinner) updateProgress(spinner, stepIndex, 'Installing release-manager authority module...');
  installBundledReleaseManagerPackage(pluginDir);
  await installReleaseManagerDependencies();
  // PRI-1201: install-layout is already deployed (installBundledLayoutPackage
  // above), so the dependency stage's physical copy is corrected before the
  // import probe loads the authority through its canonical sibling.
  ensureReleaseManagerResolution();
  await verifyReleaseManagerAuthorityImports();
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Installing plugin...');
  await installPluginToStaging(pluginDir, options.language, backupDir);
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Preparing core library for plugin...');
  ensureCoreDependency(getPluginExtDir());
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Validating bundled plugin dependencies...');
  await installPluginDependencies();
  components.plugin = 'verified';
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Installing pd CLI...');
  // PRI-697 review P1: keep the global-shim bookkeeping — a LATER failure
  // must undo exactly the global side effect this run caused.
  const pdCliSync = syncPdCli(pluginDir);
  if (pdCliSync.globalShim !== null) runState.globalShimRecord = pdCliSync.globalShim;
  await installPdCliDependencies();
  // G3 §10.5: materialize the sibling links AFTER the dependency stage — every
  // sibling component is already deployed at this point, and a physical copy
  // the dependency stage produced is now corrected rather than silently kept.
  ensurePdCliResolution();
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Preparing core library for pd-cli...');
  ensureCoreDependency(getInstalledPdCliDir());
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Verifying pd CLI...');
  const cliVerify = verifyPdCliShim();
  if (!cliVerify.localOk) {
    throw new Error(`PD CLI verification failed — local shim is not executable after install: ${cliVerify.localError ?? 'unknown error'}. Check Node.js and PATH configuration.`);
  }
  if (cliVerify.globalOk) {
    components.cli = 'verified';
  } else {
    components.cli = 'verified_local_only';
    components.cliLocalPath = cliVerify.localPath;
    logger.warn(`Global pd command not on PATH. Use local entry: "${cliVerify.localPath}" (always-available form: node "${path.join(getPdRuntimeDir(), 'pd-cli', 'dist', 'index.js')}"), or add ${getInstalledBinDir()} to PATH.`);
  }
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Installing pd-console...');
  installConsole(pluginDir);
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Preparing core library for console...');
  ensureCoreDependency(getInstalledConsoleDir());
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Validating bundled console dependencies...');
  await installConsoleDependencies();
  // G3 §10.5: same ordering contract as pd-cli — links after the dependency
  // stage, with every console sibling (plugin / release-manager / core /
  // host-runtime / install-layout) already deployed.
  ensureConsoleResolution();
  stepIndex++;

  // PRI-912 (SPEC-P1′-A): dedup the plugin's bundled @principles/core copy
  // into a canonical junction only after EVERY component is deployed, so a
  // conversion that breaks runtime resolution fails the console probe below
  // and lands in the EXISTING fail → restoreBackup channel (no new
  // rollback mechanism). Runs before the journal 'staged' transition: an
  // install that failed here is still fully covered by the backups.
  if (spinner) updateProgress(spinner, stepIndex, 'Reconciling canonical core junction...');
  const coreReconciliation = reconcilePluginCoreCanonicalJunction();
  stepIndex++;
  // ADR-0024 D-2: all runtime content is laid down — the new installation
  // is staged (nothing has been discarded yet; backups still hold the old one).
  const coreWarnings = coreReconciliation.skipped.filter((skip) => skip.reason !== 'copy_absent');
  journalInstallerTransitionDegrading(journal, journal.lastState, 'staged', 'runtime components installed'
    + (coreWarnings.length === 0 ? '' : `; shared runtime file check: ${JSON.stringify(coreWarnings)}`));

  // The new CLI and Console strictly read 005. Complete all known 004 schema
  // upgrades under the stopped-writer contract before starting either process.
  if (context.ledgerMaintenance) await context.ledgerMaintenance.stageSchema();

  if (spinner) updateProgress(spinner, stepIndex, 'Verifying pd-console...');
  const consoleVerify = await verifyConsole(options.workspaceDir);
  runState.unconfirmedProbeChildren.push(...consoleVerify.unconfirmedChildren);
  if (consoleVerify.ok) {
    components.console = 'configured';
    components.consoleEntrypoint = consoleVerify.url;
    runState.consoleProcess = consoleVerify.process;
  } else {
    // SPEC v1.2 §14: attempt-level diagnostics travel with the failure so
    // the journal records every port/PID/status/identity outcome. The
    // message states ONLY the probe fact — whether anything was rolled back
    // is decided by the actual restore below and reported there (review
    // 2026-11-02: never claim "rolled back" before the restore ran).
    const attemptsSummary = consoleVerify.attempts
      .map((a) => `port=${a.port} pid=${a.pid ?? '?'} outcome=${a.outcome}${a.httpStatus !== undefined ? ` http=${a.httpStatus}` : ''}${a.stderrTail ? ` stderr="${a.stderrTail.slice(-160)}"` : ''}`)
      .join(' | ');
    throw new ConsoleVerifyError(
      `Console verification failed: all ${CONSOLE_PORT_MAX_RETRIES} port attempts failed (${attemptsSummary}). Installation was not activated.`,
      consoleVerify.attempts,
    );
  }
  stepIndex++;
  // ADR-0024 D-2: the console probe passed — the staged installation is live.
  journalInstallerTransitionDegrading(journal, journal.lastState, 'probed', `console verified at ${consoleVerify.url}`);

  if (spinner) updateProgress(spinner, stepIndex, 'Copying templates...');
  const templatesCount = await copyCoreTemplates({
    pluginDir,
    language: options.language,
    workspaceDir: options.workspaceDir,
    mode: options.mode,
  });
  const principlesCount = await copyPrinciplesLayer({
    pluginDir,
    language: options.language,
    workspaceDir: options.workspaceDir,
    mode: options.mode,
  });
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Generating config.yaml...');
  // Round-3 remediation P1: for the WorkBuddy host the LLM runtime profile
  // is GOVERNANCE state — WorkBuddyHostInstaller applies it to the
  // governance workspace config (the file its worker/console/hook chain
  // reads). Writing it here too would create a second truth. Other hosts
  // keep the historical project-dir profile (Fix-4 behavior, unchanged).
  const { configPath: configYamlPath, created: projectConfigCreated } = await generateConfigYamlConfig(
    options.workspaceDir,
    options.host === 'workbuddy' ? undefined : options.runtimeProfile,
  );
  verification.features = 'passed';
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Creating config...');
  if (installsOpenClaw(options.host)) {
    await ensureOpenClawWorkspaceDeclaration(options.workspaceDir, options.channels);
  }
  stepIndex++;

  // PRI-686 Fix C: after pinning PD canonical, check OpenClaw's resolved
  // main-agent workspace against it. Read-only; a divergence means PD
  // commands and hooks would write to two different state trees.
  try {
    const divergence = detectOpenClawMainWorkspaceDivergence(options.workspaceDir);
    if (divergence.divergent) {
      logger.warn(
        `Workspace divergence detected: ${divergence.detail}. ` +
        `${divergence.nextAction} ` +
        `Until fixed, OpenClaw sessions in "${divergence.openclawMainWorkspace}" may be unable to record pain signals (needs_evidence).`,
      );
    }
  } catch (e) {
    logger.warn(`OpenClaw workspace divergence check failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
  }

  if (spinner) updateProgress(spinner, stepIndex, 'Initializing PD databases...');
  try {
    const pdCliEntry = path.join(getInstalledPdCliDir(), 'dist', 'index.js');
    execFileSync(process.execPath, [pdCliEntry, 'runtime', 'init', '--confirm', '--json', '--workspace', options.workspaceDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' },
    });
  } catch (err) {
    // rc-9: surface failure — do not silently swallow.
    // Non-fatal: the runtime-chain probe and runtime hooks will surface DB issues.
    const initWarn = runtimeInitFailure(err);
    if (context.ledgerMaintenance) throw new Error(`PD runtime initialization failed: ${initWarn}`, {cause: err});
    logger.warn(`pd runtime init failed (non-fatal): ${initWarn}`);
  }
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Verifying runtime chain...');
  try {
    // Probe the installed CLI/core configuration chain against the real target
    // workspace. This is read-only: it verifies that the installed entry loads
    // core, resolves the workspace, and evaluates the current configuration
    // without writing demo data or activating rules.
    const pdCliRoot = path.resolve(getInstalledPdCliDir());
    const pdCliEntry = path.resolve(pdCliRoot, 'dist', 'index.js');
    if (pdCliEntry !== pdCliRoot && !pdCliEntry.startsWith(pdCliRoot + path.sep)) {
      throw new Error(`pd-cli entry escapes install dir: ${pdCliEntry}`);
    }
    if (!existsSync(pdCliEntry) || !statSync(pdCliEntry).isFile()) {
      throw new Error(`pd-cli entry missing: ${pdCliEntry}`);
    }
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    await execFileAsync(process.execPath, [pdCliEntry, 'config', 'doctor', '--json', '--workspace', options.workspaceDir], {
      windowsHide: true,
      timeout: RUNTIME_CHAIN_VERIFICATION_TIMEOUT_MS,
      env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' },
    });
    verification.runtimeChain = 'passed';
  } catch (e) {
    // State the probe fact only; rollback outcome is journaled and reported by
    // the failure handler below.
    throw new Error(`Runtime-chain verification failed: ${e instanceof Error ? e.message : String(e)}. Installation was not activated.`, { cause: e });
  }
  stepIndex++;

  if (spinner) updateProgress(spinner, stepIndex, 'Updating host config...');
  const hostInstallCtx: Parameters<WorkBuddyHostInstaller['install']>[0] = {
    workspaceDir: options.workspaceDir,
    pluginDir,
    language: options.language,
    mode: options.mode,
    ...(options.host === 'workbuddy' && projectConfigCreated ? { freshWorkbuddyConfigPath: configYamlPath } : {}),
    runtimeProfile: options.runtimeProfile
      ? {
          provider: options.runtimeProfile.provider,
          model: options.runtimeProfile.model,
          apiKeyEnv: options.runtimeProfile.apiKeyEnv,
          baseUrl: options.runtimeProfile.baseUrl,
        }
      : undefined,
  };
  // The Codex binding needs its workspace to exist (the launcher refuses a
  // binding_workspace_missing). PRI-1247: under `--host all` this is the
  // host's own default; the review round extends materialization to the
  // redirect target of an explicit install run against another host's
  // workspace (the old condition only covered `--host all` non-explicit).
  // Review (2026-11-18): materialize ONLY when this run serves Codex —
  // the requested target or a persisted Codex sibling being refreshed.
  // Any other run never needed a Codex workspace, and an unwritable
  // CODEX_HOME must not roll back hosts the operator actually asked for.
  // A materialize failure is therefore attributed to Codex's own
  // install/refresh result below, keeping the other hosts' error
  // isolation intact.
  let codexWorkspaceDir: string | undefined;
  let codexWorkspaceRedirected = false;
  let codexWorkspaceError: string | undefined;
  // PRI-1278 Phase 5 review: materialize a Codex workspace ONLY when Codex
  // is the REQUESTED target. A refresh-only Codex (a plain `--yes` upgrade
  // with no --host) must reuse its recorded binding via
  // resolveExistingHostWorkspaceForRefresh — never create/rebind to this
  // run's neutral workspace.
  const requestsCodex = options.host === 'codex' || options.host === 'all';
  if (requestsCodex) {
    try {
      const materialized = await materializeCodexWorkspace(options, {
        resolve: (target, notes) => resolveCodexHostWorkspace(options, notes),
        ensureDir: (dir) => fse.ensureDir(dir),
        warn: (message) => logger.warn(message),
      });
      ({ codexWorkspaceDir, redirected: codexWorkspaceRedirected } = materialized);
    } catch (error) {
      codexWorkspaceError = error instanceof Error ? error.message : String(error);
      logger.warn(`Host "codex" workspace materialization failed: ${codexWorkspaceError}`);
    }
  }
  // A redirected Codex workspace is itself a Service-Host candidate. The
  // main runtime-init above targets options.workspaceDir (often OpenClaw),
  // while Codex setup deliberately uses --skip-init; initialize the real
  // redirected workspace through the same installed pd-cli mechanism so
  // ownership cannot outrun discovery authorization.
  if (codexWorkspaceDir !== undefined && codexWorkspaceRedirected && codexWorkspaceError === undefined) {
    try {
      const pdCliEntry = path.join(getInstalledPdCliDir(), 'dist', 'index.js');
      execFileSync(process.execPath, [pdCliEntry, 'runtime', 'init', '--confirm', '--json', '--workspace', codexWorkspaceDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' },
      });
    } catch (err) {
      codexWorkspaceError = `pd runtime init failed for redirected Codex workspace ${codexWorkspaceDir}: ${runtimeInitFailure(err)}`;
      logger.warn(`Host "codex" workspace initialization failed: ${codexWorkspaceError}`);
    }
  }
  const hostResults = await runHostInstallers(options.host, hostInstallCtx, { codexWorkspaceDir, codexWorkspaceError });

  // Report host install results (rc-9: surface failures, don't silently swallow).
  // rc-9 propagation: if ANY host installer FAILED, the aggregate install
  // result is NOT successful — callers (CLI, tests) must see the failure.
  // Previously failures were only logged, leaving `success: true` even when
  // a host adapter failed to install (silent failure).
  //
  // Marketplace contract (2026-11-07): a host result carrying
  // manualActionRequired (Codex Marketplace install pending) is NOT a
  // failure of the install transaction. It must not throw — throwing here
  // used to roll back the SHARED runtime and left the already-successful
  // OpenClaw install pointing at a restored-away runtime (the --host all
  // defect). Manual actions are surfaced as an explicit partial completion:
  // the runtime stays installed and usable, the manifest claims only hosts
  // that actually installed, and the exit code is non-zero so automation
  // cannot mistake partial for complete.
  const { failures: hostFailures, manualActions: hostManualActions } = partitionHostInstallResults(hostResults);
  const hostFailureMessages = hostFailures.map((hr) => `Host "${hr.hostId}": ${hr.reason ?? 'unknown failure'}. Next: ${hr.nextAction}`);
  for (const msg of hostFailureMessages) {
    logger.warn(msg);
  }
  // PRI-1249: a host that installed but had to work around something the
  // Owner should know (e.g. an unverifiable same-name MCP entry PD refused
  // to touch) must not be silent — the workaround is reported, never hidden.
  for (const hr of hostResults) {
    for (const warning of hr.warnings ?? []) logger.warn(`Host "${hr.hostId}": ${warning}`);
  }
  for (const hr of hostResults) {
    if (hr.success && hr.configAction === 'skipped') {
      logger.info(`Host "${hr.hostId}" install: ${hr.reason ?? 'skipped'}. Next: ${hr.nextAction}`);
    }
  }

  if (hostFailures.length > 0) {
    throw new Error(`Host installation failed: ${hostFailureMessages.join(' | ')}`);
  }

  // Shared-runtime consistency: this run replaced `~/.pd/runtime`, so every
  // OTHER host already recorded in the manifest still pins the previous MCP
  // server version in its own mcp-binding.json and would fail closed at the
  // next launch (binding_version_mismatch). Refresh them through their real
  // host installers here — best effort only: the requested host succeeded,
  // and a sibling refresh failure must not roll back the working runtime.
  const { refreshTargets } = hostPlan;
  const refreshedResults: HostInstallResult[] = [];
  const refreshedWorkspaceDirs: string[] = [];
  for (const refreshTarget of refreshTargets) {
    if (spinner) updateProgress(spinner, stepIndex, `Refreshing ${refreshTarget} host binding...`);
    // PRI-1278 Phase 5 review: a refresh must re-use the host's RECORDED
    // workspace. Passing this run's target (a neutral `~/pd-workspace` when
    // --host was omitted) silently moved Codex/OpenClaw to a new directory.
    if (refreshTarget === 'codex' || refreshTarget === 'openclaw' || refreshTarget === 'workbuddy') {
      const existing = refreshTarget === 'openclaw' && context.openClawRefreshBinding !== undefined
        ? context.openClawRefreshBinding
        : resolveExistingHostWorkspaceForRefresh(refreshTarget);
      if (!existing.ok) {
        logger.warn(`Host "${refreshTarget}" refresh skipped: ${existing.reason}. The existing host binding was KEPT unchanged. Next: ${existing.nextAction}`);
        refreshedResults.push({
          success: false,
          hostId: refreshTarget,
          configAction: 'skipped',
          reason: `existing binding could not be read: ${existing.reason}`,
          nextAction: existing.nextAction,
        });
        continue;
      }
      refreshedWorkspaceDirs.push(existing.workspaceDir);
      const refreshCtx: HostInstallContext = { ...hostInstallCtx, workspaceDir: existing.workspaceDir };
      const refreshResults = await runHostInstallers(refreshTarget, refreshCtx, { codexWorkspaceDir: existing.workspaceDir, codexWorkspaceError });
      refreshedResults.push(...refreshResults);
      for (const hr of refreshResults) {
        if (hr.success) {
          logger.info(`Host "${hr.hostId}" refresh: ${hr.configAction === 'updated' ? 'updated' : 'no change needed'}${hr.reason ? ` — ${hr.reason}` : ''} (workspace ${existing.workspaceDir} from ${existing.source}).`);
          for (const warning of hr.warnings ?? []) logger.warn(`Host "${hr.hostId}": ${warning}`);
        } else {
          logger.warn(`Host "${hr.hostId}" refresh failed: ${hr.reason ?? 'unknown failure'}. Next: ${hr.nextAction ?? `npx create-principles-disciple install --host ${hr.hostId}`}`);
        }
      }
      continue;
    }
    const refreshResults = await runHostInstallers(refreshTarget, hostInstallCtx, { codexWorkspaceDir, codexWorkspaceError });
    refreshedResults.push(...refreshResults);
    for (const hr of refreshResults) {
      if (hr.success) {
        logger.info(`Host "${hr.hostId}" refresh: ${hr.configAction === 'updated' ? 'updated' : 'no change needed'}${hr.reason ? ` — ${hr.reason}` : ''}.`);
        // PRI-1249: the sibling refresh is exactly the path that silently
        // skipped WorkBuddy's re-bind before this fix — its warnings must be
        // as visible as a first install's.
        for (const warning of hr.warnings ?? []) logger.warn(`Host "${hr.hostId}": ${warning}`);
      } else {
        // rc-9: never silent — state the reason and the exact recovery step.
        logger.warn(`Host "${hr.hostId}" refresh failed: ${hr.reason ?? 'unknown failure'}. Next: ${hr.nextAction ?? `npx create-principles-disciple install --host ${hr.hostId}`}`);
      }
    }
  }
  // UPDATE CHAIN (2026-11-11): one visible line per host this run touched.
  // First installs and upgrades share it, so an already-installed host being
  // brought forward can never be silent (Owner report).
  const hostSummary = summarizeTouchedHosts([...hostResults, ...refreshedResults]);
  // PRI-1249: the warnings of BOTH sets travel with the result — `--json`
  // silences logger.warn, so without this a successful install that had to
  // work around a host condition reports success with no trace of it.
  const hostWarnings = collectHostWarnings([...hostResults, ...refreshedResults]);
  if (hostSummary.length > 0) {
    logger.info('Install summary:');
    for (const line of hostSummary) logger.info(`  ${line}`);
  }
  // Manual-action hosts (e.g. Codex awaiting the Marketplace step) STAY in
  // the install manifest: the manifest records the hosts PD serves on this
  // machine (uninstall reads it to decide shared-runtime removal), not a
  // per-run success ledger. Dropping a pending host here could let a later
  // sibling-host uninstall remove the shared runtime while the pending
  // host's registration still points at it — the exact A3 hazard class
  // this fix exists to close. Real install state remains file-based truth
  // (checkInstallStatus / host detect()).
  // The workspaces[] list is the migration authority, so it must name the
  // ACTUAL host-bound directories this run serves — including a redirected
  // Codex workspace, WorkBuddy governance, `--host all`, and every verified
  // sibling-host refresh — not merely the caller's cwd-shaped workspace.
  const runTargets = resolveProvisioningTargets({
    host: options.host,
    workspaceDir: options.workspaceDir,
    ...(codexWorkspaceDir !== undefined ? { codexWorkspaceDir } : {}),
  });
  // Existing-install hostless runs are often upgrade/migration invocations
  // whose workspace came from detection (~/pd-workspace or PD_WORKSPACE_DIR),
  // not Owner intent. Registering that guess before reading the migration
  // authority would let the same run self-authorize it. Only an explicit
  // hostless --workspace is a registration target; verified sibling refresh
  // bindings below remain authoritative.
  const registrationRunTargets = freshInstallRun
    ? runTargets
    : runTargets.filter((target) => target.host !== 'none' || options.workspaceExplicit === true);
  const servedWorkspaceDirs = [
    ...registrationRunTargets.map((target) => target.workspaceDir),
    ...refreshedWorkspaceDirs,
  ];
  writeInstallManifest({
    hosts: installManifestHosts,
    workspaces: (current) => mergeInstallManifestWorkspacesFor(current, servedWorkspaceDirs),
  });
  // PRI-709 P0-1: persist the metadata source after the manifest write, so
  // the durable tier cannot be clobbered by the same install.
  persistReleaseMetadataSource();
  // PRI-732: provision the pinned TUF trust anchor in the SAME transaction
  // position as the metadata source — the official installer transaction is
  // the only production writer of the trust root. An invalid pinned root
  // fails the install loudly (the transaction below rolls back to the
  // previous runtime); a differing existing anchor is kept and reported
  // (rotation is separate governance work, never a silent overwrite).
  try {
    const trustOutcome = provisionBootstrapTrustRoot({ pdHome: getPdDir(), payloadRoot: pluginDir });
    if (trustOutcome.outcome === 'provisioned') {
      logger.info(`Pinned release trust root installed (key ${trustOutcome.keyIds.join(', ')}), expires ${trustOutcome.expires}.`);
    } else if (trustOutcome.outcome === 'retained-existing') {
      logger.warn(`${trustOutcome.note} Anchor kept at ${trustOutcome.trustRootPath}; payload carried ${trustOutcome.sourcePath}.`);
    }
    // already-pinned (idempotent) and skipped-no-source (pre-PRI-732
    // payloads stay unconfigured) are expected quiet states.
  } catch (error) {
    if (error instanceof TrustRootValidationError) {
      throw new Error(`Release trust root provisioning refused the install (${error.reason}): ${error.message} ${error.nextAction}`, { cause: error });
    }
    throw error;
  }
  // PRI-850 (SPEC v0.3 §6.1, ADR-0024 §6): deliver the bootstrap update
  // executor in the same installer transaction — stage from this package,
  // probe the staged bytes through the strict JSON protocol, activate by
  // rename-swap, and register with a re-verifiable digest. Delivery failure
  // is a DEGRADED install (the product payload itself is unaffected): it is
  // logged, journaled, and later surfaces observably as
  // `bootstrap_not_registered` on update checks, with repair-update-chain
  // as the recovery path — it never bricks the product install.
  try {
    await deliverBootstrapExecutor({
      pdHome: getPdDir(),
      // The installer shipped in THIS payload — never the executing package:
      // during an update the executor is the executing package, and sourcing
      // from it would re-pin the executor to its own stale code forever.
      sourcePackageDir: resolveBootstrapExecutorSourceDir(pluginDir),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.warn(`Bootstrap update executor delivery failed — updates will refuse with bootstrap_not_registered until repaired: ${detail}`);
    if (journal.lastState !== null) {
      journalInstallerTransitionDegrading(journal, journal.lastState, journal.lastState, `bootstrap executor delivery failed: ${detail}`);
    }
  }

  if (context.ledgerMaintenance) {
    // Unlike normal refresh, this compatibility-breaking upgrade cannot
    // retire old data while any host still points at the previous runtime.
    const results = [...hostResults, ...refreshedResults];
    const affected = partitionHostInstallResults(results);
    if (affected.failures.length || affected.manualActions.length || context.ledgerMaintenance.hosts.some((host) => !results.some((result) => result.hostId === host && result.success))) throw new Error('Complete all installed host refreshes before the one-time ledger cutover.');
    // Codex can report a normal refresh as successful even when its cached
    // payload freshness is unverifiable. For retiring the old reader, verify
    // the actual PLUGIN_DATA cohort against the exact new canonical version.
    const codex = results.find((result) => result.hostId === 'codex');
    if (codex) {
      const pluginRoot = codex.configPath;
      const canonical = readCanonicalRuntimeCohort(getPdRuntimeDir());
      const pin = pluginRoot ? readPinnedRuntimeCohort(pluginRoot) : undefined;
      const marketplace = pluginRoot ? path.basename(path.dirname(path.dirname(pluginRoot))) : '';
      const dataRoot = marketplace ? resolvePluginDataRoot(getCodexHomeDir(), marketplace) : undefined;
      const installed = dataRoot ? readInstalledRuntimeCohort(path.join(dataRoot, 'runtime')) : undefined;
      if (!canonical || !pin || !installed || !cohortsEqual(pin, canonical) || !cohortsEqual(installed, canonical)) throw new Error('Codex cached runtime version is not verified against the new PD release. Source preserved.');
    }
    const child = await killConsoleChild();
    if (child && !child.exited) throw new Error('PD verification process did not exit; source preserved.');
    await context.ledgerMaintenance.beforeCommit();
  }
  // ADR-0024 D-2: host installers completed and the install manifest is
  // written — the new installation is fully activated (backups not yet
  // discarded, so a crash here still recovers via the backup).
  journalInstallerTransitionDegrading(journal, journal.lastState, 'activated', 'host installers completed; install manifest written');

  // Persist the forward-only intent before the existing irreversible runtime
  // retention/commit lane. No JSON cutover occurs until journal and identity
  // are confirmed below.
  if (context.ledgerMaintenance) context.ledgerMaintenance.markCommitIntent();

  // PRI-853 (SPEC §5 retention, §8 cleanup ordering): the just-superseded
  // runtime set is RETAINED as the supported previous release (rollback /
  // data-compat window material); only OLDER retained sets beyond the newest
  // are pruned. Deletion of the freshest backup would strand code rollback.
  // Review 2026-11-02 (Major: data integrity): while a PRIOR failed
  // transaction is still recovery-pending (restore_incomplete/deferred/
  // install_residue marker, no resolution record), pruning OLDER backup
  // sets could destroy the last good version's backup — the newest set here
  // is this run's just-superseded (possibly half-deployed) tree, and the
  // old "current + one previous" window cannot protect the original. Skip
  // pruning for this run; it resumes once the pending set is resolved
  // (written below, at confirm time) on a subsequent install.
  const { transactionsDir } = resolvePdHomePaths(getPdDir());
  const recoveryPendingBeforePrune = findRecoveryPendingTransactionIds(transactionsDir);
  if (recoveryPendingBeforePrune.length > 0) {
    logger.warn(`Recovery pending for ${recoveryPendingBeforePrune.length} prior failed transaction(s) (${recoveryPendingBeforePrune.join(', ')}) — keeping ALL backup sets this run (no pruning); normal retention resumes on the next install after this one confirms.`);
  } else {
    retainSupersededBackup(backupDir, runtimeBackupDir);
  }
  // ADR-0024 D-2: retention/pruning of OLDER sets is the commit point of the
  // transaction.
  // PRI-1376: the per-host post-update guidance is derived from the SAME host
  // facts this run produced (hostResults / manualActions / components) and
  // journaled ON the confirmed transition — the Console's transaction reader
  // surfaces it so a novice user is told, per host, exactly which manual step
  // keeps data collection working after the update. Absent (not empty) when
  // the run touched no host with guidance (e.g. host=none).
  const postInstallGuidance = buildPostInstallGuidance({
    hostResults,
    ...(hostManualActions.length > 0 ? { manualActions: hostManualActions } : {}),
    components,
    operatorWorkspaceDir: options.workspaceDir,
  });
  journalInstallerTransitionDegrading(
    journal,
    journal.lastState,
    'confirmed',
    'previous release retained; older sets pruned; install complete',
    postInstallGuidance.hosts.length > 0 ? postInstallGuidance : undefined,
  );
  // PRI-709 P0-2: active.json is the deployment identity source, written
  // journal-first — after `confirmed`, never before it.
  if (context.ledgerMaintenance && (journal.degraded || journal.lastState !== 'confirmed')) throw new Error('Runtime commit was not recorded durably; source preserved.');
  const activeRecord = commitInstallerActiveRecord(journal);
  if (context.ledgerMaintenance) {
    if (!activeRecord.written) throw new Error('New runtime identity was not committed; source preserved.');
    // Runtime is authoritative before data cleanup; a failure here is a
    // forward retry, never a rollback to a reader of the retired JSON file.
    await context.ledgerMaintenance.afterCommit();
  }
  // G1 (review 2026-11-02 Minor: recovery alarm never clears): now that this
  // install physically completed (confirmed), any prior recovery-pending
  // failed transaction it just superseded IS resolved — record that fact so
  // recovery surfaces stop alarming about it. Fail-safe: resolution writing
  // is best-effort; an unwritable record keeps the alarm (conservative).
  for (const pendingId of recoveryPendingBeforePrune) {
    try {
      writeRecoveryResolution(transactionsDir, {
        resolvedTransactionId: pendingId,
        resolvedByTransactionId: journal.transactionId,
      });
      logger.info(`Recorded recovery resolution: failed transaction ${pendingId} superseded by ${journal.transactionId}`);
    } catch (resolutionError) {
      logger.warn(`Could not record recovery resolution for ${pendingId} (alarm stays): ${resolutionError instanceof Error ? resolutionError.message : String(resolutionError)}`);
    }
  }

  // PRI-1281 Phase 3 / PRI-1278 consolidation: user-level OS scheduler
  // reconciliation + ownership provisioning. POST-COMMIT by design — the
  // runtime transaction is already confirmed, so every bridge failure is a
  // WARNING, never a reported install failure (ERR-197). The consent intent
  // is resolved by the caller; the installer enforces the hard rules itself:
  //  1. an upgrade NEVER enables implicitly (only an explicit flag may);
  //  2. ownership is handed over ONLY when the scheduler is verified
  //     enabled — there is no companion fallback;
  //  3. an upgrade flips ownership ONLY after the one-time switch evidence
  //     gate: no legacy continuous worker process may still consume the
  //     workspace (process scan below, BEFORE the first provision write).
  let serviceHostOutcome: ServiceHostInstallOutcome;
  try {
    const freshInstall = freshInstallRun;
    const requestedConsent = options.serviceHost ?? {
      // Defensive default for callers that predate the consent contract:
      // explicit flags only, never an implicit fresh-install enable.
      intent: options.enableServiceHost === true
        ? 'enable'
        : options.registerServiceHost === true
          ? 'register_only'
          : 'refresh_if_registered',
      source: 'explicit_flag' as const,
    };
    const consent = requestedConsent.intent === 'enable'
      && requestedConsent.source !== 'explicit_flag'
      && !freshInstall
      ? {
          intent: 'refresh_if_registered' as const,
          source: 'policy' as const,
        }
      : requestedConsent;
    if (consent !== requestedConsent) {
      logger.warn('Service Host scheduler enable was requested implicitly on an EXISTING installation — downgraded to refresh-if-registered. Run `pd service enable` explicitly to arm automatic runs.');
    }
    const scheduler = await reconcileServiceHostScheduler({
      pdHome: getPdDir(),
      intent: consent.intent,
      source: consent.source,
      freshInstall,
      warn: (message) => logger.warn(message),
      info: (message) => logger.info(message),
    });
    // Fresh installs ALWAYS run the provisioning step: even when ownership
    // cannot be handed over yet it records a durable PER-WORKSPACE pending
    // entry, which is what a later explicit `--enable-service-host` install
    // resumes. A multi-host install records every real target independently
    // (`--host all` → OpenClaw + Codex), instead of the last one overwriting
    // the others.
    //
    // An existing installation migrates ONLY with explicit consent for a
    // workspace registered in the authoritative install manifest. Pending
    // entries remain per-workspace metadata/host hints; they never create a
    // migration target by themselves.
    const pending: { entries: readonly PendingProvisioningMarker[]; warning?: string } = freshInstall
      ? { entries: [] }
      : readAllPendingProvisioning(getPdDir());
    if (pending.warning !== undefined) logger.warn(pending.warning);
    const manifest = freshInstall
      ? { workspaces: [] as readonly string[] }
      : readManifestWorkspacesForProvisioning();
    if (!freshInstall && manifest.warning !== undefined) logger.warn(manifest.warning);
    const provisioning = await provisionServiceHostInstallTargets({
      pdHome: getPdDir(),
      freshInstall,
      consentIntent: consent.intent,
      consentSource: consent.source,
      scheduler,
      runTargets,
      pendingEntries: pending.entries,
      manifestWorkspaces: manifest.workspaces,
      warn: (message) => logger.warn(message),
      info: (message) => logger.info(message),
      openClawGatewayQuiesce,
      openClawGatewayQuiesceFn: probeOpenClawGatewayQuiesceForMigration,
    });
    serviceHostOutcome = {
      freshInstall,
      scheduler,
      provisioning,
      nextAction: provisioning?.nextAction ?? scheduler.nextAction,
    };
  } catch (bridgeError) {
    const detail = bridgeError instanceof Error ? bridgeError.message : String(bridgeError);
    logger.warn(`Service Host reconciliation threw (${detail}) — the install itself is unaffected; run pd service status manually.`);
    serviceHostOutcome = {
      freshInstall: freshInstallRun,
      scheduler: {
        state: 'failed',
        registered: null,
        enabled: null,
        detail: `reconciliation_threw:${detail}`,
        nextAction: 'Run `pd service status --json` and repair the Service Host manually; no ownership change was attempted.',
        warnings: [detail],
      },
      provisioning: null,
      nextAction: 'Run `pd service status --json` and repair the Service Host manually; no ownership change was attempted.',
    };
  }
  if (spinner) {
    // rc-9: the runtime transaction IS committed here, but a pending host
    // manual action (e.g. the Codex Marketplace install) makes the run a
    // partial completion — "Install complete!" would be the exact
    // misleading-success texture this contract exists to remove.
    if (hostManualActions.length === 0) {
      spinner.succeed('Install complete!');
    } else {
      spinner.warn(`Install partially complete — ${hostManualActions.length} manual step(s) pending (details below)`);
    }
  }

  // P0-2: terminate + join the verified child before any later step that
  // may touch the runtime tree (here: none destructive, but a wedged child
  // must not leak past the install either).
  await killConsoleChild();

  // Task 8: auto-launch console via `pd console open` (reuses PRI-300
  // handleConsoleOpen — no new launcher subsystem). A fresh install opens
  // the browser on /welcome for onboarding. An update launches nothing: the
  // console the update was started from hands itself over to the new
  // release, and `pd console open` beside it would only add a second one.
  // Detached so the console survives installer exit.
  // WorkBuddy remediation: the console manages the GOVERNANCE workspace for
  // this host — the directory hook/worker read — never the project dir.
  const consoleWorkspaceDir = resolveConsoleWorkspaceDir(activeHostTarget, options.workspaceDir, getHomeDir());
  const launchResult = mode.launchConsole === false
    ? { manualOpenCommand: `pd console open --workspace "${consoleWorkspaceDir}"`, consoleUrl: undefined, fallbackAction: undefined }
    : await autoLaunchConsole(consoleWorkspaceDir);

  // PRI-645: report the ACTUAL effective channels (registry default +
  // sparse override). Never mask an explicit Owner disable with the
  // requested channels — that would re-create ERR-042 (reporting the
  // requested config instead of the actual state).
  const actualEnabledChannels = readEnabledChannelsFromConfigYaml(options.workspaceDir);
  const cliWorking = components.cli === 'verified' || components.cli === 'verified_local_only';
  // Marketplace contract (2026-11-07): a pending manual action (e.g. the
  // Codex Marketplace install) makes the run an explicit PARTIAL completion —
  // never a full success (no fake "Install complete!"), never a runtime
  // rollback either. The runtime component itself is verified; the pending
  // step is host-side and must be surfaced with a non-zero exit code.
  const isComplete = components.plugin === 'verified' && cliWorking && components.console === 'configured' && hostManualActions.length === 0;
  const manualActionReason = hostManualActions.length > 0
    ? `Partial completion: ${hostManualActions.map((hr) => `host "${hr.hostId}" requires a manual step (${hr.reason ?? 'manual action required'})`).join('; ')}`
    : undefined;
  const manualActionNext = hostManualActions.length > 0
    ? hostManualActions.map((hr) => `Host "${hr.hostId}": ${hr.nextAction}`).join(' | ')
    : undefined;
  // A host installer failure means the install is not fully successful,
  // even if all component verifications passed. The operator should see
  // success=false and be guided to fix the failed host.
  const nextActions: string[] = [];
  if (components.cli === 'verified') {
    nextActions.push(`pd runtime canary --workspace "${consoleWorkspaceDir}" --json`);
  } else if (components.cli === 'verified_local_only' && components.cliLocalPath) {
    nextActions.push(`"${components.cliLocalPath}" runtime canary --workspace "${consoleWorkspaceDir}" --json`);
  }
  if (components.console === 'configured') {
    if (launchResult.consoleUrl) {
      // Console auto-launched — point user at the live URL.
      nextActions.push(`Console ready at ${launchResult.consoleUrl} (browser opened automatically)`);
    } else {
      // EP-03: auto-launch did not succeed (or, for an update, was not asked
      // for) — keep the manual start instruction.
      nextActions.push(`${launchResult.manualOpenCommand} (listens on 127.0.0.1 only)`);
    }
  }
  if (launchResult.fallbackAction) {
    nextActions.push(launchResult.fallbackAction);
  }
  if (manualActionNext !== undefined) {
    nextActions.push(manualActionNext);
  }
  return {
    success: isComplete,
    workspaceDir: options.workspaceDir,
    configYamlPath,
    templatesCount: templatesCount + principlesCount,
    components,
    verification,
    enabledChannels: actualEnabledChannels,
    nextAction: nextActions.join(' | '),
    consoleUrl: launchResult.consoleUrl,
    hostResults,
    ...(refreshedResults.length > 0 ? { hostRefreshResults: refreshedResults } : {}),
    ...(hostWarnings.length > 0 ? { hostWarnings } : {}),
    hostSummary,
    ...(legacyBackupMigrationFailures !== undefined ? { legacyBackupMigrationFailures } : {}),
    ...(manualActionReason !== undefined ? { reason: manualActionReason, manualActions: hostManualActions } : {}),
    journal: installerJournalRecord(journal),
    serviceHost: serviceHostOutcome,
    hostAdapter: options.host,
  };
}
