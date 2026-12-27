import { existsSync } from 'fs';
import fse from 'fs-extra';
import * as path from 'path';
import { type ChildProcess } from 'child_process';
import ora from 'ora';
import { select } from '@inquirer/prompts';
import { logger, terminalPresentation } from './utils/logger.js';
import { checkOpenClawGateway, stopOpenClawGateway, restartOpenClawGateway, type OpenClawGatewayStatus } from './utils/env.js';
import { t } from './i18n.js';
import { type InstallOptions } from './prompts.js';
import { getConfigYamlPath, getPdDir, getPdRuntimeDir, getInstallManifestPath, getPluginExtDir, getPdBackupsDir, type ComponentStatus, type VerificationResult } from './mvp-config.js';
import { detectInstalledHosts } from './installers/index.js';
import { runWorkbuddyEarlyPreflight } from './installers/workbuddy-host-installer.js';
import { scanLegacyLedgerWriters, type OpenClawGatewayQuiesce } from './service-host-provisioning.js';
import { resolveInstallManifestHosts, readPersistedInstallHosts, withDetectedHosts, planUpgradeHosts, readManifestWorkspacesForProvisioning } from './installer/manifest-and-hosts.js';
import { setActiveHostTarget, deploysOpenClawPayload, installsOpenClaw, installsWorkbuddy } from './installer/host-target.js';
import { SELF_CONTAINED_DEPENDENCY_NEXT_ACTION, SelfContainedDependencyError, missingNpmDistributedComponents, decideInstallPayloadMode, activePayloadMode, setActivePayloadMode, preflightSelfContainedReleaseAsset } from './installer/payload-dependencies.js';
import { assertUsableWorkspaceDir } from './installer/workspace-paths.js';
import { terminalProgressSurface, plainProgressSurface, narratedProgress, updateProgress } from './installer/progress.js';
import type { ProgressSurface } from './installer/progress.js';
import { migrateLegacyPdBackups, reportLegacyBackupMigration, BackupIntegrityError, backupExistingInstall, restoreBackup, cleanUnactivatedFreshInstall, rollbackGlobalPdShim } from './installer/backup-and-rollback.js';
import type { RestoreBackupResult } from './installer/backup-and-rollback.js';
import { checkBuiltPlugin, describeRestoredStateGaps } from './installer/plugin-and-shim-deployment.js';
import { CONSOLE_CHILD_GRACEFUL_EXIT_TIMEOUT_MS, CONSOLE_CHILD_KILL_EXIT_TIMEOUT_MS, terminateAndJoinChild, ConsoleVerifyError } from './installer/console-verification.js';
import type { ChildJoinResult } from './installer/console-verification.js';
import { assertOpenClawWorkspaceDeclarationCompatible } from './installer/workspace-declaration.js';
import { openClawGatewayQuiesceFromObservedStatus, openClawMigrationRequiresGatewayCheck, resolveExistingHostWorkspaceForRefresh, readHostWorkspaceBinding, legacyLedgerHostDefaultWorkspaces } from './installer/workspace-binding.js';
import type { InstallResult, LegacyBackupMigrationFailure, InstallRunMode } from './installer/host-orchestration.js';
import { resolveInstallerPayloadIdentity, beginInstallerJournal, journalInstallerTransition, journalInstallerTransitionDegrading, installerJournalRecord } from './installer/journal.js';
import type { InstallerJournal, InstallerPayloadIdentity } from './installer/journal.js';
import { executeInstallRuntimeDeployment } from './installer/install-runtime-deployment.js';
import type { InstallDeploymentRunState } from './installer/install-runtime-deployment.js';
import { inspectLegacyLedgerUpgrade, hasLedgerMaintenanceMarker, LegacyLedgerMaintenance, loadPackagedLedgerMigration, loadPackagedStateSchemaMigration, type LedgerMaintenancePorts } from './installer/legacy-principle-ledger-gate.js';

import { runServiceHostCli } from './service-host-bridge.js';

type GatewayAction = 'stop' | 'proceed' | 'abort';

/** Decide how to handle a running gateway before any install mutation. */
async function resolveGatewayAction(
  status: OpenClawGatewayStatus,
  opts: { stopGateway: boolean; interactive: boolean; allowProceed?: boolean },
): Promise<GatewayAction> {
  if (opts.stopGateway) return 'stop';
  if (!opts.interactive) return 'abort';
  const allowProceed = opts.allowProceed !== false;
  const portInfo = status.port ? ` (port ${status.port})` : '';
  const pidInfo = status.pid ? `, PID ${status.pid}` : '';
  logger.warn(`${t('gateway_running')}${portInfo}${pidInfo}.`);
  logger.warn(t('gateway_lock_warning'));
  const choice = await select<GatewayAction>({
    message: t('gateway_prompt_title'),
    choices: [
      { value: 'stop', name: t('gateway_choice_stop') },
      ...(allowProceed ? [{ value: 'proceed' as const, name: t('gateway_choice_proceed') }] : []),
      { value: 'abort', name: t('gateway_choice_abort') },
    ],
  });
  return choice === 'proceed' && !allowProceed ? 'abort' : choice;
}

/** Structured failure result for a gateway pre-flight refusal before mutation. */
function buildGatewayRefusalResult(
  options: InstallOptions,
  detail: { reason: string; nextAction: string; error?: string },
): InstallResult {
  return {
    success: false,
    workspaceDir: options.workspaceDir,
    configYamlPath: getConfigYamlPath(options.workspaceDir),
    templatesCount: 0,
    components: { plugin: 'skipped', cli: 'skipped', console: 'skipped' },
    verification: { features: 'skipped', runtimeChain: 'skipped' },
    enabledChannels: options.channels,
    nextAction: detail.nextAction,
    reason: detail.reason,
    ...(detail.error !== undefined ? { error: detail.error } : {}),
  };
}

// eslint-disable-next-line @typescript-eslint/max-params -- (options, payloadDir, runMode, adoptedTransaction) mirrors the four independent concerns of an install run; the 4th is optional and only supplied by the PRI-698 orchestrator
export async function install(
  options: InstallOptions,
  pluginDir: string,
  mode: InstallRunMode = {},
  // PRI-698 Phase 1: optional externally-opened transaction (ReleaseManager
  // apply orchestration). When provided, its identity and journal file are
  // adopted verbatim and the 'planned' append is skipped (the orchestrator
  // already journaled planned → downloaded → verified; Tier-1 applied there).
  // Undefined keeps the historical standalone behavior byte-for-byte.
  transaction?: InstallerJournal,
): Promise<InstallResult> {
  // `quiet` (= jsonMode) suppresses human output / spinner. `nonInteractive`
  // (--yes/--non-interactive/--json) gates PROMPTING. They differ for `--yes`
  // (human output on, but must NOT prompt). nonInteractive defaults to quiet
  // because jsonMode always implies non-interactive.
  const quiet = mode.quiet === true;
  const nonInteractive = mode.nonInteractive ?? quiet;
  setActiveHostTarget(options.host);

  // Refuse an unusable workspace pointer before ANY side effect — the gateway
  // may already have been stopped and the workspace already templated by the
  // time the config writer runs, and the rollback path does not undo workspace
  // files. Validated here, the failure costs nothing.
  assertUsableWorkspaceDir(options.workspaceDir);

  // PRI-1278 Phase 5: a FIRST install is proven by the absence of the PD
  // install manifest BEFORE this run mutates anything. Only a first install
  // may adopt the new background default (scheduler enable + ownership
  // provisioning); every existing installation keeps its recorded lifecycle.
  const freshInstallRun = !existsSync(getInstallManifestPath());

  // Decide the payload shape once: self-contained (release asset) or
  // npm-distributed (registry-resolved dependencies). A present `_release`
  // asset keeps the hard preflight; the npm-distributed shape must pass
  // the component form-gate or fail loud naming what is missing.
  setActivePayloadMode(decideInstallPayloadMode(pluginDir));
  if (activePayloadMode === 'self-contained') {
    try {
      await preflightSelfContainedReleaseAsset(pluginDir);
    } catch (error) {
      const preflightError = error instanceof SelfContainedDependencyError
        ? error
        : new SelfContainedDependencyError({
          reason: 'self_contained_asset_preflight_failed',
          nextAction: SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
          message: error instanceof Error ? error.message : String(error),
          component: 'Release asset',
          cause: error,
        });
      return {
        success: false,
        workspaceDir: options.workspaceDir,
        configYamlPath: getConfigYamlPath(options.workspaceDir),
        templatesCount: 0,
        components: { plugin: 'skipped', cli: 'skipped', console: 'skipped' },
        verification: { features: 'skipped', runtimeChain: 'skipped' },
        enabledChannels: options.channels,
        nextAction: preflightError.nextAction,
        reason: preflightError.reason,
        component: preflightError.component,
        dependency: preflightError.dependency,
        error: `${preflightError.message} — ${t('rollback_no_changes')}`,
      };
    }
  } else {
    if (!quiet) logger.warn('npm-distributed package detected — resolving component dependencies from the npm registry.');
    const missing = missingNpmDistributedComponents(pluginDir);
    if (missing.length > 0) {
      return {
        success: false,
        workspaceDir: options.workspaceDir,
        configYamlPath: getConfigYamlPath(options.workspaceDir),
        templatesCount: 0,
        components: { plugin: 'skipped', cli: 'skipped', console: 'skipped' },
        verification: { features: 'skipped', runtimeChain: 'skipped' },
        enabledChannels: options.channels,
        nextAction: 'The package is incomplete — reinstall it: npm cache clear --force && npx create-principles-disciple@latest. No changes were made.',
        reason: `npm_bundle_incomplete: missing ${missing.join(', ')}`,
        component: 'Release asset',
        error: `Bundled components incomplete (missing ${missing.join(', ')}) — the npm package is corrupted or truncated. No changes were made.`,
      };
    }
  }
  // PRI-874 review: fail-closed has to mean "does not ENTER the install flow",
  // not merely "does not install". Resolving the payload identity only inside
  // beginInstallerJournal() (below) refused an unstamped payload AFTER the
  // gateway had been stopped and the workspace directory created — a failed
  // install that still left the Owner with a downed gateway and a stray
  // directory, i.e. a recovery problem. Resolve and validate it HERE, before
  // any side effect, and hand the same value to beginInstallerJournal() so the
  // identity is computed exactly once.
  //
  // Only when this run opens its own transaction: an externally adopted
  // transaction (ReleaseManager apply orchestration) supplies its identity
  // verbatim and was never resolved from the payload, so the pre-flight must
  // not invent a stricter rule for it.
  let preResolvedIdentity: InstallerPayloadIdentity | undefined;
  if (transaction === undefined) {
    try {
      preResolvedIdentity = resolveInstallerPayloadIdentity(pluginDir);
    } catch (error) {
      // EVERY resolution failure refuses here — not only the identity-contract
      // class. Resolving the identity READS the payload (`_release/manifest.json`,
      // `pd-cli/package.json`, `_release/product-identity.json`), so an
      // EACCES/EPERM/EBUSY read is a real defect in the payload being installed.
      // Letting it continue would have the installer stop the gateway and create
      // the workspace FIRST and only then fail at beginInstallerJournal() — a
      // refused install that still left the Owner with a downed gateway and a
      // stray directory. "Fail closed" has to mean "does not enter the install
      // flow", so the same structured refusal the post-mutation catch would have
      // produced is returned here instead, one step earlier and with zero side
      // effects (no backup yet, nothing to clean up).
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        workspaceDir: options.workspaceDir,
        configYamlPath: getConfigYamlPath(options.workspaceDir),
        templatesCount: 0,
        components: { plugin: 'skipped', cli: 'skipped', console: 'skipped' },
        verification: { features: 'skipped', runtimeChain: 'skipped' },
        enabledChannels: options.channels,
        nextAction: t('next_no_changes_other'),
        reason: `install_failed_before_mutation: ${message}`,
        error: `${message} — ${t('rollback_no_changes')}`,
      };
    }
  }
  // PRI-1062: WorkBuddy hard preflights run BEFORE any side effect — including
  // the gateway stop below. A running WorkBuddy holds settings.json with
  // exclusive sharing (the commit-stage rename fails with EPERM after minutes
  // of npm work). Check host file locks up front, before deploying anything.
  // WorkBuddy owns the command-hook shell; a native PD installer does not
  // need to launch Bash or WSL to install the Node hook.
  //
  // Ordering is load-bearing: this must precede the gateway pre-flight. On
  // `--host all` the gateway block below may STOP the Owner's OpenClaw
  // gateway, and a refusal that returns from here would leave it stopped —
  // `restartedGateway` is only honoured at the end of the install flow.
  if (installsWorkbuddy(options.host)) {
    const workbuddyPreflight = runWorkbuddyEarlyPreflight();
    if (!workbuddyPreflight.ok) {
      logger.error(workbuddyPreflight.reason);
      return buildGatewayRefusalResult(options, {
        reason: `workbuddy_preflight_failed: ${workbuddyPreflight.reason}`,
        nextAction: workbuddyPreflight.nextAction,
      });
    }
  }

  // Gateway lock pre-flight: a running gateway holds native-module file handles
  // that make the backup rename fail with EPERM. Decide stop/abort/proceed
  // BEFORE mutating anything (cli-5: abort/stop-failed paths must not mutate).
  let restartedGateway = false;
  const explicitOwnershipMigration = options.serviceHost !== undefined
    ? options.serviceHost.intent === 'enable' && options.serviceHost.source === 'explicit_flag'
    : options.enableServiceHost === true;
  let openClawGatewayQuiesce: OpenClawGatewayQuiesce = {
    ok: false,
    reason: 'OpenClaw Gateway quiescence was not evaluated before install',
  };
  // Host coverage must be known BEFORE the Gateway gate: on an upgrade the
  // run may refresh an already-installed OpenClaw sibling even when this
  // invocation names only Codex/none. This is a read-only plan; the identical
  // persisted/detected state is planned again inside the transaction below.
  const persistedHostsForPreflight = freshInstallRun ? [] : readPersistedInstallHosts();
  const detectedHostsForPreflight = detectInstalledHosts();
  const preflightHostPlan = planUpgradeHosts(
    options.host,
    persistedHostsForPreflight,
    freshInstallRun ? [] : detectedHostsForPreflight,
  );
  // The packaged new runtime refuses legacy ledger reads. Detect legacy
  // sources across all authoritative existing workspaces BEFORE stopping a
  // host, touching the runtime, or entering rollback. The existing gateway /
  // scheduler ownership checks cannot attest that every old writer is gone.
  // Never advertise a successful update that would strand that data.
  const knownHosts = [...new Set([...persistedHostsForPreflight, ...detectedHostsForPreflight.map((host) => host.hostId)])];
  const ledgerHosts = knownHosts.filter((host): host is 'codex' | 'openclaw' | 'workbuddy' => host === 'codex' || host === 'openclaw' || host === 'workbuddy');
  const ledgerGate = inspectLegacyLedgerUpgrade({
    workspaceDir: options.workspaceDir,
    manifest: freshInstallRun ? { workspaces: [] } : readManifestWorkspacesForProvisioning(),
    bindings: ledgerHosts.map(readHostWorkspaceBinding),
    defaultWorkspaces: ledgerHosts.flatMap(legacyLedgerHostDefaultWorkspaces),
  });
  const needsLedgerMaintenance = !ledgerGate.ok || hasLedgerMaintenanceMarker(getPdDir());
  if ((!ledgerGate.ok && !ledgerGate.scopeVerified) || (needsLedgerMaintenance && transaction !== undefined)) {
    return buildGatewayRefusalResult(options, {
      reason: ledgerGate.ok ? 'legacy_ledger_standalone_installer_required' : ledgerGate.reason,
      nextAction: 'Close all PD hosts and use the official standalone installer for this one-time data upgrade. Do not delete the old ledger.',
    });
  }
  const requiresGatewayCheck = openClawMigrationRequiresGatewayCheck({
    ...options,
    refreshTargets: preflightHostPlan.refreshTargets,
  });
  const gatewayStatus = requiresGatewayCheck
    ? await checkOpenClawGateway()
    : null;
  if (requiresGatewayCheck && gatewayStatus !== null && !gatewayStatus.isRunning) {
    // A negative port probe is evidence only when the gateway configuration
    // itself was readable enough to name the port. Missing/malformed config is
    // unverifiable for ownership migration, while ordinary upgrades keep the
    // historical non-blocking absence behavior.
    openClawGatewayQuiesce = openClawGatewayQuiesceFromObservedStatus(gatewayStatus, explicitOwnershipMigration);
  }
  if (gatewayStatus?.isRunning === true) {
    const action = await resolveGatewayAction(gatewayStatus, {
      stopGateway: options.stopGateway,
      interactive: !nonInteractive,
      allowProceed: !explicitOwnershipMigration && !needsLedgerMaintenance,
    });
    if (action === 'abort') {
      logger.warn(t('gateway_aborted_reason'));
      return buildGatewayRefusalResult(options, {
        reason: `gateway_running_aborted: ${t('gateway_aborted_reason')}`,
        nextAction: t('gateway_aborted_next'),
      });
    }
    if (action === 'stop') {
      if (!quiet) logger.info(t('gateway_stopping'));
      const stopRes = await stopOpenClawGateway(gatewayStatus, {
        requireProcessExit: explicitOwnershipMigration || needsLedgerMaintenance,
      });
      if (!stopRes.ok) {
        logger.error(`${t('gateway_stop_failed')} ${stopRes.error ?? ''}`);
        return buildGatewayRefusalResult(options, {
          reason: `gateway_stop_failed: ${t('gateway_stop_failed_reason')}${stopRes.error ? ` — ${stopRes.error}` : ''}`,
          // PRI-944: the instruction must match what was actually measured.
          // A port that cleared while the process lingered is a slow exit, and
          // telling the Owner to fight a process that is already leaving is a
          // false instruction. Everything else — verified still running, or an
          // effect we could not measure at all — keeps the manual-stop advice.
          nextAction: stopRes.reason === 'stop_confirmation_timeout'
            ? t('gateway_stop_unconfirmed_next')
            : t('gateway_stop_failed_next'),
          error: stopRes.error,
        });
      }
      if (!quiet) logger.success(t('gateway_stopped'));
      openClawGatewayQuiesce = {
        ok: true,
        evidence: 'process_exited',
        ...(gatewayStatus.pid !== undefined ? { pid: gatewayStatus.pid } : {}),
      };
      restartedGateway = true; // restart after install, even on failure
    } else {
      // action === 'proceed': user accepted the risk of EPERM.
      logger.warn(t('gateway_proceed_warn'));
    }
  }

  // A terminal gets the spinner. A quiet run that asked to be narrated gets
  // the relay instead of `null`, so every `if (spinner)` step report still
  // flows somewhere; a quiet run that did not stays silent as before.
  const spinner: ProgressSurface | null = quiet
    ? (mode.onProgress === undefined ? null : narratedProgress(mode.onProgress))
    : terminalPresentation() !== 'plain' && process.stderr.isTTY === true
      ? terminalProgressSurface(ora({ text: t('progress_start'), color: 'blue' }).start())
      : plainProgressSurface();
  let backupDir: string | null = null;
  let runtimeBackupDir: string | null = null;
  // ADR-0024 D-2: non-null once the transaction is planned (first mutation is imminent).
  let journal: InstallerJournal | null = null;
  let installManifestHosts: string[];
  const components: ComponentStatus = { plugin: 'skipped', cli: 'skipped', console: 'skipped' };
  const verification: VerificationResult = { features: 'skipped', runtimeChain: 'skipped' };
  // P0-2 (review 2026-11-02 Major): probe children from earlier port attempts
  // whose exit could not be confirmed. They ride along until the terminal
  // join below — a later verified port never orphans them.
  // CP-6: true once the run has started deploying runtime components (after
  // the backup step). With no pre-existing install (no backup), a failure
  // after this point must clean up instead of claiming "not modified".
  // PRI-697 review P1: global pd shim side effect, recorded when the
  // npm-distributed payload wrote PD-owned shims into the npm global bin
  // dir. Null until syncPdCli runs (or when no global write was attempted).
  const runState: InstallDeploymentRunState = {
    consoleProcess: null,
    unconfirmedProbeChildren: [],
    mutationStarted: false,
    globalShimRecord: null,
  };
  let stepIndex = 0;
  // PRI-726: the result object the try/catch is about to return, held so the
  // finally block can attach the gateway restart notice to the SAME object
  // the caller receives (a finally block cannot rewrite an inline return).
  let pendingResult: InstallResult | undefined;
  let maintenanceRollbackVerified = true;
  let extensionWasAbsent = false;
  // §8.5: legacy backup-migration failures ride the structured InstallResult
  // (--json silences logger.warn; a degrade must never become invisible).
  let legacyBackupMigrationFailures: LegacyBackupMigrationFailure[] | undefined;

  // P0-2: bounded terminate + exit join over EVERY probe child we still own
  // (the verified child plus any earlier unconfirmed ones). The aggregated
  // join result decides whether destructive directory operations may proceed
  // — an unconfirmed child may hold native-module handles inside the runtime
  // tree (R8 experiment).
  const killConsoleChild = async (): Promise<ChildJoinResult | null> => {
    const targets: ChildProcess[] = [...runState.unconfirmedProbeChildren];
    runState.unconfirmedProbeChildren = [];
    if (runState.consoleProcess) {
      targets.push(runState.consoleProcess);
      runState.consoleProcess = null;
    }
    if (targets.length === 0) return null;
    let aggregated: ChildJoinResult | null = null;
    for (const child of targets) {
      const join = await terminateAndJoinChild(child);
      if (!join.exited) {
        logger.error(`Console child (pid=${child.pid ?? '?'}) could not be confirmed exited after SIGKILL (graceful ${CONSOLE_CHILD_GRACEFUL_EXIT_TIMEOUT_MS}ms + kill ${CONSOLE_CHILD_KILL_EXIT_TIMEOUT_MS}ms)`);
      }
      // Worst result wins: one unconfirmed child must gate destructive
      // operations even when every other child exited cleanly.
      if (aggregated === null || !join.exited) aggregated = join;
    }
    return aggregated;
  };

  let packagedMigration: LedgerMaintenancePorts['migrate'] | undefined;
  const maintenance = needsLedgerMaintenance ? new LegacyLedgerMaintenance(getPdDir(), ledgerGate.ok ? [] : ledgerGate.pendingWorkspaces, {
    schemaWorkspaces: ledgerGate.workspaces,
    scheduler: (op) => runServiceHostCli(getPdDir(), ['service', op]),
    scan: () => scanLegacyLedgerWriters(),
    migrate: (workspace, migrationMode) => {
      if (!packagedMigration) throw new Error('Packaged ledger migration unavailable.');
      return packagedMigration(workspace, migrationMode);
    },
  }) : undefined;
  try {
    if (maintenance) {
      try {
        await maintenance.prepare();
      } catch (error) {
        // A pre-existing, unreadable or concurrently owned maintenance marker
        // does not prove the old runtime and databases are safe to resume.
        if (!maintenance.ownsRecord && hasLedgerMaintenanceMarker(getPdDir())) maintenanceRollbackVerified = false;
        pendingResult = buildGatewayRefusalResult(options, { reason: 'legacy_ledger_maintenance_not_quiescent', nextAction: String(error) });
        return pendingResult;
      }
    }
    // CP-9 (2026-09-05 investigation): the workspace must exist before any
    // step touches it — console verification spawns the server with
    // --workspace and `pd-cli runtime init` writes under it, while workspace
    // creation used to happen only as a side effect of the LATE template
    // copy step. An explicit --workspace pointing at a new directory
    // therefore failed the install halfway through (leaving the CP-6
    // residue). First statement INSIDE the try: an ensureDir failure
    // (permissions / invalid path) flows into the unified failure result
    // below instead of rejecting the install() promise (P1 review finding).
    await fse.ensureDir(path.resolve(options.workspaceDir));

    // OpenClaw only: the MCP launcher re-derives the governance workspace from
    // this PD-owned file, because the host strips PD_WORKSPACE_DIR / HOME from
    // MCP children. An existing declaration for a DIFFERENT workspace must
    // refuse the install BEFORE any runtime mutation — otherwise the install
    // would report success while pd-recall served another workspace.
    if (installsOpenClaw(options.host)) {
      assertOpenClawWorkspaceDeclarationCompatible(options.workspaceDir);
    }

    if (spinner) updateProgress(spinner, stepIndex, 'Checking built plugin...');
    await checkBuiltPlugin(pluginDir);
    verification.manifestActivation = 'verified';
    stepIndex++;

    if (spinner) updateProgress(spinner, stepIndex, 'Backing up existing install...');
    // ADR-0024 D-2 (PRI-664): journal-first — record 'planned' BEFORE the
    // first runtime mutation (the backup rename). Tier-1 policy: if the
    // journal cannot be written at all, refuse before mutating (fail loud,
    // zero side effects) rather than performing an unjournaled mutation
    // (refusal over silent degradation, ADR-0024 §2.4 rule 4).
    journal = transaction ?? beginInstallerJournal(pluginDir, preResolvedIdentity);
    if (transaction === undefined) {
      try {
        journalInstallerTransition(journal, null, 'planned', `host=${options.host} mode=${options.mode}`);
      } catch (journalError) {
        if (spinner) spinner.fail('Install failed');
        const journalDetail = journalError instanceof Error ? journalError.message : String(journalError);
        logger.error(`${t('journal_write_refused')} ${t('journal_write_detail')} ${t('install_detail')}: ${journalDetail}`);
      return {
        success: false,
        workspaceDir: options.workspaceDir,
        configYamlPath: getConfigYamlPath(options.workspaceDir),
        templatesCount: 0,
        components,
        verification,
        enabledChannels: options.channels,
        nextAction: 'Resolve write access to ~/.pd/transactions (disk space / permissions), then re-run the installer. No changes were made.',
        reason: `transaction_journal_unavailable: ${journalDetail}`,
        error: t('journal_write_refused'),
        journal: { transactionId: journal.transactionId, journalPath: journal.journalPath, degraded: true },
      };
      }
    }
    // Validate the existing host-ownership record before mutating runtime or
    // host config. A malformed manifest must not be discovered only after the
    // old installation has already been replaced (rc-3/rc-9).
    const persistedHostsBeforeRun = readPersistedInstallHosts();
    // UPDATE CHAIN (2026-11-11): a host installed outside the manifest (e.g. a
    // Codex Marketplace plugin added by hand) used to stay on the old release
    // while the upgrade reported success. Detect every host that already
    // carries PD and include it in BOTH the manifest record and the refresh
    // set, so one upgrade brings all hosts forward without uninstall/reinstall.
    const detectedHostsBeforeRun = detectInstalledHosts();
    // PRI-1278 Phase 5: a FIRST install never inherits a host from machine
    // leftovers or a sibling detection — the operator chose the host adapter
    // (or chose none). Only an EXISTING install widens its coverage.
    const hostPlan = planUpgradeHosts(
      options.host,
      freshInstallRun ? [] : persistedHostsBeforeRun,
      freshInstallRun ? [] : detectedHostsBeforeRun,
    );
    // The physical deployment may widen to an existing OpenClaw host, but the
    // requested target stays unchanged. Never widen after the gateway gate was
    // skipped: retry with the newly observed host included in preflight.
    if (hostPlan.refreshTargets.includes('openclaw') && !requiresGatewayCheck) {
      throw new Error('OpenClaw host coverage changed after preflight. Re-run the installer to refresh its extension after the gateway check.');
    }
    // OpenClaw's current payload can itself hold the binding evidence. Read it
    // before moving that payload to backup; an unverifiable sibling keeps its
    // old extension and retains the existing refresh-skipped outcome.
    const openClawRefreshBinding = hostPlan.refreshTargets.includes('openclaw')
      ? resolveExistingHostWorkspaceForRefresh('openclaw')
      : undefined;
    setActiveHostTarget(options.host, hostPlan.refreshTargets.filter((target) =>
      target !== 'openclaw' || openClawRefreshBinding?.ok === true));
    installManifestHosts = withDetectedHosts(
      resolveInstallManifestHosts(options.host),
      freshInstallRun ? [] : detectedHostsBeforeRun,
    );
    for (const detectedHost of hostPlan.newlyCovered) {
      logger.info(`Detected installed host "${detectedHost.hostId}" (${detectedHost.evidence}) — included in this upgrade.`);
    }
    if (installsOpenClaw(options.host)) {
      const migration = migrateLegacyPdBackups();
      reportLegacyBackupMigration(migration, getPdBackupsDir());
      // §8.5: migration failures ride the structured InstallResult — `--json`
      // silences logger.warn, so this field is the only durable copy of WHAT
      // stayed behind, WHERE it is, and WHAT to do next (rc-9). Non-fatal:
      // `success` is unaffected.
      if (migration.failed.length > 0) {
        legacyBackupMigrationFailures = migration.failed.map((failure) => ({
          name: failure.name,
          // The ACTUAL preserved-in-place path, captured at the failure site
          // (the legacy root itself, one of its entries, or an extensions
          // sibling) — synthesizing it from the name pointed JSON consumers at
          // the wrong original (Devin Round 4 #4).
          source: failure.source,
          reason: failure.reason,
          nextAction: `The original was preserved in place. Inspect it and move it into ${getPdBackupsDir()} manually when safe.`,
        }));
      }
    }
    const { backupDir: backupDirFromResult, runtimeBackupDir: runtimeBackupDirFromResult, extensionWasAbsent: extensionWasAbsentFromResult } = backupExistingInstall(options.host, deploysOpenClawPayload());
    backupDir = backupDirFromResult;
    runtimeBackupDir = runtimeBackupDirFromResult ?? null;
    extensionWasAbsent = extensionWasAbsentFromResult === true;
    stepIndex++;

    pendingResult = await executeInstallRuntimeDeployment({
      options,
      pluginDir,
      spinner,
      stepIndex,
      journal,
      backupDir,
      runtimeBackupDir,
      installManifestHosts,
      hostPlan,
      openClawRefreshBinding,
      freshInstallRun,
      legacyBackupMigrationFailures,
      quiet,
      mode,
      openClawGatewayQuiesce,
      components,
      verification,
      runState,
      killConsoleChild,
      ...(maintenance ? { ledgerMaintenance: {
        hosts: ledgerHosts,
        async stageSchema() {
          const schema = await loadPackagedStateSchemaMigration(getPdRuntimeDir());
          try { await maintenance.stageSchema(ledgerGate.workspaces, schema); }
          catch (cause) { throw new Error(`State database schema upgrade failed: ${String(cause)}`, {cause}); }
        },
        markCommitIntent() {
          maintenance.markCommitIntent();
          runState.ledgerRuntimeCommitted = true;
        },
        async beforeCommit() {
          packagedMigration = await loadPackagedLedgerMigration(getPdRuntimeDir());
          maintenance.validateBeforeCommit();
        },
        async afterCommit() {
          runState.ledgerRuntimeCommitted = true;
          await maintenance.completeAfterCommit();
        },
      } } : {}),
    });
    return pendingResult;
  } catch (error) {
    if (spinner) spinner.fail('Install failed');
    if (runState.ledgerRuntimeCommitted || maintenance?.committed) {
      // The old runtime may no longer read the data. Never restore it after
      // the new runtime and one-time data upgrade reached the commit point.
      pendingResult = { ...buildGatewayRefusalResult(options, { reason: journal?.lastState === 'confirmed' ? 'legacy_ledger_runtime_committed_retry' : 'legacy_ledger_forward_retry_required', nextAction: 'Keep all PD hosts closed and re-run the official installer to finish the one-time upgrade.', error: String(error) }), components, verification, ...(journal ? { journal: installerJournalRecord(journal) } : {}) };
      return pendingResult;
    }

    // P0-2: terminate + join the child BEFORE any restore attempt. An
    // unconfirmed child may hold native-module handles inside the runtime
    // tree; restoring under it is exactly the PRI-1069 failure mode (EPERM
    // mid-delete, half-restored runtime).
    const childJoin = await killConsoleChild();

    // ADR-0024 D-2: record the outcome (journal may be null when the throw
    // happened before the transaction was planned — zero side effects then).
    // `failed` and `rolled_back` are BOTH terminal states and one journal
    // file must end at exactly one terminal state (the strict reader rejects
    // any transition after a terminal one), so the outcome is either-or:
    // - backup restored (a real rollback happened) → `rolled_back`
    // - no backup existed (mutation never started), restore failed, or
    //   restore deferred (child unconfirmed) → `failed`
    const errorMsgRaw = error instanceof Error ? error.message : String(error);
    const childUnconfirmed = childJoin !== null && !childJoin.exited;
    const probeHadJoinFailure = error instanceof ConsoleVerifyError && error.hadJoinFailure;
    let restoreResult: RestoreBackupResult;
    let restoreDeferred = false;
    let schemaRestoreFailure: string | undefined;
    if (maintenance?.hasSchemaChanges && !childUnconfirmed && !probeHadJoinFailure) {
      try { await maintenance.rollbackSchema(); }
      catch (rollbackError) { schemaRestoreFailure = String(rollbackError); }
    }
    if (childUnconfirmed || probeHadJoinFailure || schemaRestoreFailure !== undefined) {
      // I-4 (SPEC v1.2 §17): an unconfirmed probe child forbids destructive
      // directory operations. Keep everything on disk; surface a machine-
      // readable marker the recovery scan (P0-4) will NOT skip.
      restoreDeferred = true;
      restoreResult = {
        restored: false,
        partial: true,
        error: schemaRestoreFailure ?? `child (pid=${childJoin && !childJoin.exited ? 'unconfirmed' : 'probe-child'}) not confirmed exited; destructive restore deferred`,
      };
    } else if (error instanceof BackupIntegrityError) {
      // P0-3: the backup step itself failed midway and its compensation also
      // failed — restore from the paths the error carries.
      restoreResult = restoreBackup(error.extensionBackupDir ?? backupDir, error.runtimeBackupDir ?? runtimeBackupDir);
    } else {
      restoreResult = restoreBackup(backupDir, runtimeBackupDir, extensionWasAbsent && runState.mutationStarted);
    }

    const errorMsg = errorMsgRaw;
    // ERR-046 / rc-9: never claim a restore that didn't happen. When backupDir
    // is null, the backup step never completed (it threw — e.g. EPERM — or
    // there was no existing install), so the existing install was never moved
    // and nothing was restored. The old code printed "Previous install has been
    // restored." here, which was misleading (success-shaped, no restore).
    const isLockError = /EPERM|EBUSY|EACCES|operation not permitted/i.test(errorMsg);
    const extDir = getPluginExtDir();
    // EP-11: all operator-visible failure/rollback text goes through t().
    // P0-3: a BackupIntegrityError means a tree IS displaced into a backup
    // location even though the local variables are still null — count it.
    const hasBackup = Boolean(backupDir || runtimeBackupDir) || error instanceof BackupIntegrityError;
    maintenanceRollbackVerified = !restoreDeferred && (!hasBackup || restoreResult.restored);
    // CP-6 (2026-09-05 investigation, E-003/E-014): a FRESH install (no
    // pre-existing install → no backup) that failed mid-deployment used to
    // leave ~/.pd/runtime and the extension copy fully populated while the
    // message claimed "No changes were made" — silent half-install residue
    // that OpenClaw could load as an orphan plugin. Remove what this run
    // deployed and report the truth instead.
    // PR #1526 review fix: the earlier `!isLockError` exclusion assumed lock
    // errors can only fire before any mutation. They cannot — EPERM/EACCES/
    // EBUSY raised by a cpSync/config write AFTER core already landed on disk
    // is still a lock-shaped error, and skipping cleanup then left residue
    // behind a "No changes were made" report. Cleanup now keys on the actual
    // write state (mutationStarted) alone; if the cleanup itself is
    // permission-restricted, freshCleanup.failed names the residue (rc-9).
    // hasBackup=true keeps its restore path, and a lock error before
    // mutationStarted=true correctly keeps the no-changes messages below.
    // Review 2026-11-02 (Major/Minor): the cleanup is computed BEFORE the
    // journal write so PARTIAL-clean residue can be journaled with a machine-
    // readable marker (`install_residue:`) instead of vanishing behind a
    // terminal `failed`; and restore_deferred FORBIDS it — the probe child may
    // still hold runtime-tree handles, and rmSync under it is the exact
    // PRI-1069 failure mode.
    const freshCleanup = !hasBackup && runState.mutationStarted && !restoreDeferred
      ? cleanUnactivatedFreshInstall()
      : undefined;

    if (freshCleanup?.failed.length) maintenanceRollbackVerified = false;

    if (journal) {
      const restoreFailed = hasBackup && !restoreResult.restored;
      const freshResidue = !hasBackup && freshCleanup !== undefined && freshCleanup.failed.length > 0;
      // SPEC v1.2 §14: attempt-level diagnostics ride along in the recovery
      // markers too — the recovery list reads journal details, not thrown
      // error objects (review 2026-11-02 Minor).
      const attemptsNote = error instanceof ConsoleVerifyError && error.attempts.length > 0
        ? ` attempts=[${error.attempts.map((a) => `port=${a.port} pid=${a.pid ?? '?'} outcome=${a.outcome}${a.httpStatus !== undefined ? ` http=${a.httpStatus}` : ''}${a.exitCode !== undefined ? ` exit=${a.exitCode}` : ''}`).join(', ')}];`
        : '';
      let detail: string;
      if (restoreDeferred) {
        detail = `restore_deferred:${attemptsNote} ${restoreResult.error ?? 'child not confirmed exited'}; backups and live trees preserved at extension=${backupDir ?? '-'} runtime=${runtimeBackupDir ?? '-'}; close the reported processes and re-run the installer to retry recovery`;
      } else if (restoreFailed) {
        // P0-4: machine-readable marker prefix — the recovery list (Console
        // recoveryStatus) must surface terminal-failed transactions whose
        // PHYSICAL install was left inconsistent instead of skipping them.
        const preserved = [...(restoreResult.extension?.preservedDirs ?? []), ...(restoreResult.runtime?.preservedDirs ?? [])];
        detail = `restore_incomplete:${attemptsNote} ${restoreResult.error ?? 'unknown'}; preserved=[${preserved.join(', ')}]; extension=${restoreResult.extension?.status ?? 'n/a'} runtime=${restoreResult.runtime?.status ?? 'n/a'}; re-run the installer to retry recovery`;
      } else if (freshResidue && freshCleanup !== undefined) {
        detail = `install_residue: fresh-install cleanup left residue: ${freshCleanup.failed.map((f) => `${f.dir} (${f.error})`).join(', ')}; ${errorMsgRaw}`;
      } else if (hasBackup && restoreResult.restored) {
        // A successful rollback that still left quarantine residue must name
        // it in the journal (review 2026-11-02 Minor: residue invisible in
        // the rolled_back path).
        const residueNotes = [restoreResult.extension?.detail, restoreResult.runtime?.detail]
          .filter((note): note is string => typeof note === 'string' && note.length > 0 && note.includes('residue'));
        detail = residueNotes.length > 0 ? `${errorMsgRaw}; restore notes: ${residueNotes.join('; ')}` : errorMsgRaw;
      } else {
        detail = errorMsgRaw;
      }
      if (!restoreDeferred && !restoreFailed && hasBackup && restoreResult.restored) {
        journalInstallerTransitionDegrading(journal, journal.lastState, 'rolled_back', detail);
      } else {
        journalInstallerTransitionDegrading(journal, journal.lastState, 'failed', detail);
      }
    }

    // PRI-697 review P1: the global pd shim is a side effect OUTSIDE the
    // runtime/extension trees both cleanup paths above address. Whatever
    // the backup state, files THIS run created in the npm global bin dir
    // are this run's residue — remove them (rollbackGlobalPdShim keeps
    // PD-owned shims that pre-dated the run, so a rolled-back upgrade of a
    // previously-shimmed install keeps its old global command; the shim
    // content targets the stable installed bin dir, which the restored
    // backup re-populates).
    const globalShimRollback = runState.globalShimRecord !== null
      ? rollbackGlobalPdShim(runState.globalShimRecord)
      : undefined;
    // R2 (review): after template/config steps have run (console verified →
    // templates copied → config generated), the WORKSPACE also holds this
    // run's files — but the workspace is the operator's own directory and may
    // pre-date this run, so it is NOT wholesale-removed. Report its retention
    // honestly instead of claiming "nothing else was modified".
    const workspaceTouched = !hasBackup && runState.mutationStarted && journal?.lastState !== 'planned';
    // PRI-1102: `restored` describes the rollback operation, not the health of
    // the state it returned to. Name the gaps so "restored" is never read as
    // "usable install".
    const restoredGaps = hasBackup && restoreResult.restored ? describeRestoredStateGaps() : [];
    const rollbackSuffix = !hasBackup
      ? freshCleanup
        ? freshCleanup.failed.length === 0
          ? t('rollback_fresh_cleaned')
          : t('rollback_fresh_clean_failed').replace('{dirs}', freshCleanup.failed.map((f) => f.dir).join(', '))
        : t('rollback_no_changes')
      : restoreResult.restored
        ? restoredGaps.length === 0
          ? t('rollback_restored')
          : t('rollback_restored_incomplete').replace('{paths}', restoredGaps.join(', '))
        : t('rollback_failed')
          .replace('{restoreError}', restoreResult.error ?? '')
          .replace('{extDir}', extDir)
          .replace('{backupDir}', backupDir ?? runtimeBackupDir ?? '');
    const rollbackSuffixFinal = rollbackSuffix
      + (workspaceTouched && freshCleanup && freshCleanup.failed.length === 0 ? ` ${t('rollback_fresh_workspace_kept')}` : '')
      + (globalShimRollback !== undefined && globalShimRollback.failed.length > 0
        ? ` ${t('rollback_global_shim_residue').replace('{files}', globalShimRollback.failed.join(', '))}`
        : '');
    const rollbackNextAction = !hasBackup
      ? freshCleanup
        ? (freshCleanup.failed.length === 0 ? t('next_fresh_cleaned') : t('next_fresh_clean_failed'))
        : (isLockError
          ? t('next_no_changes_lock')
          : t('next_no_changes_other'))
      : restoreResult.restored
        ? restoredGaps.length === 0
          ? t('next_restored')
          : t('next_restored_incomplete').replace('{paths}', restoredGaps.join(', '))
        : t('next_restore_failed')
          .replace('{extDir}', extDir)
          .replace('{backupDir}', backupDir ?? runtimeBackupDir ?? '')
          .replace('{errorMsg}', errorMsg);
    const rollbackReason = !hasBackup
      ? freshCleanup
        ? (freshCleanup.failed.length === 0 && (globalShimRollback === undefined || globalShimRollback.failed.length === 0)
          ? `install_failed_unactivated_cleaned: ${errorMsg}`
          : `install_failed_unactivated_residue: ${errorMsg}`)
        : (isLockError ? `install_aborted_lock: ${errorMsg}` : `install_failed_before_mutation: ${errorMsg}`)
      : restoreResult.restored
        ? errorMsg
        : `install_failed_rollback_failed: ${errorMsg}`;
    const nextAction = error instanceof SelfContainedDependencyError
      ? restoreResult.restored || !hasBackup
        ? error.nextAction
        : `${error.nextAction} ${rollbackNextAction}`
      : errorMsg.startsWith('State database schema upgrade failed:')
        ? 'State database schema upgrade could not be completed. Keep all PD hosts closed and retry the official installer. Original ledger retained.'
        : rollbackNextAction;
    const reason = error instanceof SelfContainedDependencyError ? error.reason : rollbackReason;

    pendingResult = {
      success: false,
      workspaceDir: options.workspaceDir,
      configYamlPath: getConfigYamlPath(options.workspaceDir),
      templatesCount: 0,
      components,
      verification,
      enabledChannels: options.channels,
      nextAction,
      reason,
      component: error instanceof SelfContainedDependencyError ? error.component : undefined,
      dependency: error instanceof SelfContainedDependencyError ? error.dependency : undefined,
      error: `${errorMsg} — ${rollbackSuffixFinal}`,
      journal: journal ? installerJournalRecord(journal) : undefined,
    };
    return pendingResult;
  } finally {
    // If we stopped the gateway at the pre-flight, restart it regardless of
    // install outcome (success or failure) — never leave the gateway down.
    // rc-9: a restart failure is reported but does not override the install
    // result already computed above.
    if (maintenance && !runState.ledgerRuntimeCommitted && !maintenance.committed && maintenanceRollbackVerified) {
      try { await maintenance.restoreScheduler(); }
      catch (error) {
        maintenanceRollbackVerified = false;
        if (pendingResult) {
          pendingResult.success = false;
          pendingResult.nextAction = String(error);
          pendingResult.reason = 'legacy_ledger_scheduler_restore_failed';
        }
        logger.error(String(error));
      }
    }
    if (restartedGateway && (!maintenance || maintenance.completed || (!runState.ledgerRuntimeCommitted && !maintenance.committed && maintenanceRollbackVerified))) {
      if (!quiet) logger.info(t('gateway_restarting'));
      const restartRes = await restartOpenClawGateway();
      if (restartRes.ok) {
        if (!quiet) logger.success(t('gateway_restarted'));
      } else {
        logger.error(`${t('gateway_restart_failed')} ${restartRes.error ?? ''}`);
        // PRI-726 (rc-9): the failure must reach the Owner, not only this log.
        // The pending result is still mutable here — finally runs before the
        // caller sees the return value — so the degraded-success notice rides
        // the SAME object out; ReleaseManager/Console propagate it verbatim
        // as `gatewayNotice`. A FAILED install is never wrapped in a
        // success-shaped notice: the payload did not commit, so "degraded
        // success" would be a lie (failure isolation).
        if (pendingResult?.success) {
          pendingResult.gatewayNotice = restartRes.error
            ? `${t('gateway_restart_failed')} (${restartRes.error})`
            : t('gateway_restart_failed');
        }
      }
    }
  }
}

export { CONVERSATION_ACCESS_CONFIG_KEY, DEFAULT_RELEASE_METADATA_URL, ensureConversationAccess, shouldProvisionOnInstall, resolveProvisioningTargets, mergeManifestProvisioningTargets, installRunServesCodex, mergeInstallManifestHosts, resolveHostRefreshTargets, planUpgradeHosts, commitInstallerActiveRecord, persistReleaseMetadataSource } from './installer/manifest-and-hosts.js';
export type { ProvisioningTarget, ServiceHostProvisioningReport, UpgradeHostPlan, ActiveRecordCommitResult } from './installer/manifest-and-hosts.js';
export { resolveBootstrapExecutorSourceDir, deliverBootstrapExecutor, repairUpdateChain, repairInstallManifestHosts } from './installer/bootstrap-and-repair.js';
export type { BootstrapDeliveryResult, RepairUpdateChainResult, InstallManifestHostRepairEntry, InstallManifestHostRepairResult } from './installer/bootstrap-and-repair.js';
export { verifyNativeModules, SelfContainedDependencyError, decideInstallPayloadMode, isNpmDependencyResolutionEnabled, prepareBundledComponentDependencies, preflightSelfContainedReleaseAsset } from './installer/payload-dependencies.js';
export { validateWorkspacePath } from './installer/workspace-paths.js';
export { migrateLegacyPdBackups, reportLegacyBackupMigration, BackupIntegrityError, backupExistingInstall, restoreBackup } from './installer/backup-and-rollback.js';
export type { LegacyBackupMigrationResult, TreeRestoreResult, RestoreBackupResult } from './installer/backup-and-rollback.js';
export { checkBuiltPlugin, preparePluginInstallTarget, describeRestoredStateGaps, installPluginToStaging, renderShForwardingShim, installGlobalPdShim, tryUpgradePdCliFromNpm } from './installer/plugin-and-shim-deployment.js';
export type { GlobalPdShimResult } from './installer/plugin-and-shim-deployment.js';
export { ensurePdCliResolution, ensureConsoleResolution, ensureCodexAdapterResolution, ensureHostRuntimeResolution, ensureReleaseManagerResolution, installBundledWorkbuddyAdapter, ensureWorkbuddyAdapterResolution, reconcilePluginCoreCanonicalJunction } from './installer/bundled-components.js';
export type { CoreJunctionReconciliation } from './installer/bundled-components.js';
export { resolveConsolePortBase, terminateAndJoinChild, ConsoleVerifyError, verifyConsole, resolveConsoleWorkspaceDir } from './installer/console-verification.js';
export type { ConsoleReadyProbePolicy, ChildJoinResult, ConsoleVerifyAttempt } from './installer/console-verification.js';
export { inspectOpenClawWorkspaceDeclaration, assertOpenClawWorkspaceDeclarationCompatible, ensureOpenClawWorkspaceDeclaration } from './installer/workspace-declaration.js';
export type { OpenClawWorkspaceDeclarationInspection, OpenClawWorkspaceDeclarationWriteResult } from './installer/workspace-declaration.js';
export { readHostWorkspaceBinding, resolveExistingHostWorkspaceForRefresh, resolveResumeProvisioningHost, provisionServiceHostInstallTargets, openClawGatewayQuiesceFromObservedStatus, openClawMigrationRequiresGatewayCheck, resolveUpdateWorkspaceDir } from './installer/workspace-binding.js';
export type { UpdateWorkspaceResolution, UpdateWorkspaceSource, ResolveUpdateWorkspaceOptions, HostWorkspaceBindingSource, HostWorkspaceBinding, ServiceHostInstallProvisioningInput } from './installer/workspace-binding.js';
export { collectHostWarnings, partitionHostInstallResults, summarizeTouchedHosts, materializeCodexWorkspace, runHostInstallers } from './installer/host-orchestration.js';
export type { HostWarningRecord, InstallResult, ServiceHostInstallOutcome, LegacyBackupMigrationFailure, InstallRunMode } from './installer/host-orchestration.js';
export { beginInstallerJournal, journalInstallerTransition, journalInstallerTransitionDegrading } from './installer/journal.js';
export type { InstallJournalRecord, InstallerJournal, InstallerProductVersionSource, InstallerPayloadIdentity } from './installer/journal.js';
