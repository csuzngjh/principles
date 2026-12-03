/**
 * WorkBuddyHostInstaller — implements HostInstaller for WorkBuddy Desktop
 * (ADR-0020 third host, SPEC workbuddy-host-adapter v0.3.0 §4.1/§6).
 *
 * Registration model (frozen Phase 0 probe P01, 2026-10-12 — see
 * packages/workbuddy-adapter/tests/fixtures/host-contract/manifest-facts.json):
 * - PD owns a local marketplace directory (~/.pd/workbuddy-marketplace/) with
 *   .codebuddy-plugin/marketplace.json + the plugin skeleton copied from the
 *   bundled @principles/workbuddy-adapter payload (source must stay inside the
 *   marketplace root — the engine rejects escapes).
 * - Registration runs through the REAL engine commands when reachable:
 *     node <engine> plugin marketplace add <dir>
 *     node <engine> plugin install principles-disciple@principles-disciple-market
 * - When the engine binary is unreachable, a direct-write path may register in
 *   the frozen formats instead (enabledPlugins["name@marketplace"]:true in
 *   settings.json + installed_plugins.json v2 + versioned cache copy). The
 *   result always reports WHICH mode ran (rc-9 — never a silent degradation).
 *
 * Install ≠ enable (OD-03): install registers the plugin but NEVER flips the
 * existing host.workbuddy feature flag (quiet, registry default OFF). Explicit enable remains a
 * separate, user-visible step (enableGovernance below).
 *
 * Governance workspace (OD-07, frozen by probe P06): install explicitly
 * creates ~/.workbuddy/pd-workspace via install-layout's
 * getWorkbuddyWorkspaceDir() and registers it in ~/.pd/install.json. The dir is
 * NEVER auto-reused from Codex/OpenClaw state and NEVER deleted on uninstall
 * (it owns the governance database).
 *
 * Uninstall deletes ONLY provably-PD-owned files: our marketplace dir and our
 * versioned cache dirs. It preserves the governance database, other plugins,
 * other hosts' runtimes and the shared worker.
 *
 * Runtime Contract Rules:
 * - rc-1-treat-as-unknown: settings.json / installed_plugins.json / config.yaml
 *   are parsed as unknown and validated with guards.
 * - rc-2-no-as-bypass: membership checks use Object.hasOwn + typeof guards.
 * - rc-3-fail-loud-missing: a malformed settings.json/registry STOPS all
 *   writes (zero modification) with reason + nextAction.
 * - rc-5-object-hasown-not-in: untrusted key membership via Object.hasOwn.
 * - rc-8-safe-serialization: only strings/numbers recorded in results.
 * - rc-9-no-silent-fallback: engine-unreachable fallback is reported in the
 *   result reason; every result carries reason + nextAction.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, cpSync, renameSync } from 'node:fs';
import * as path from 'node:path';
import { getInstallLayoutPaths } from '@principles/install-layout';
import { atomicReplaceTextFile } from '../utils/config-file-io.js';
import { checkMcpRegistrationConflict, PD_MCP_SERVER_NAME } from './mcp-registration-conflict.js';
import { getHomeDir } from '../mvp-config.js';
import type { HostPluginStateSummary } from '../install-summary.js';
// Type-only import from @principles/core — erased at compile time; this
// package ships self-contained without @principles/core (PRI-625/PRI-669).
import type {
  HostInstaller,
  HostInstallContext,
  HostInstallResult,
  HostUninstallContext,
  HostUninstallResult,
  HostDetectResult,
} from '@principles/core/host';
import {
  ENGINE_COMMAND_TIMEOUT_MS,
  WORKBUDDY_PLUGIN_KEY,
  WORKBUDDY_PLUGIN_NAME,
  isRecord,
  readHostJsonFile,
  resolveWorkbuddyEnginePath,
  resolveWorkbuddyPaths,
  type WorkbuddyCommandResult,
  type WorkbuddyHostInstallerDeps,
  type WorkbuddyPaths,
} from './workbuddy/paths-and-json.js';
import {
  captureWorkbuddyPostRegistration,
  compensateWorkbuddyInstall,
  openWorkbuddyInstallTxn,
  recordWorkbuddyTxnWrite,
  snapshotWorkbuddyFile,
} from './workbuddy/transaction-rollback.js';
import {
  findWorkbuddyPluginPayload,
  mergeWorkbuddyIntoInstallManifest,
} from './workbuddy/payload-and-manifest.js';
import {
  GOVERNANCE_PROFILE_ID,
  applyWorkbuddyGovernanceRuntimeProfile,
  describeGovernanceDefaults,
  ensureWorkbuddyGovernanceEnabled,
  readWorkbuddyGovernanceFlagOverride,
  readWorkbuddyPluginState,
  setWorkbuddyGovernanceFlag,
  type FlagOverrideResult,
} from './workbuddy/governance-config.js';
import {
  gitBashUnavailableReason,
  materializeMarketplace,
  writeWorkbuddyMcpBinding,
  type WorkbuddyDetectDetails,
} from './workbuddy/preflight-and-registration.js';
import {
  initializeWorkbuddyGovernanceWorkspace,
  registerWorkbuddyPlugin,
  uninstallWorkbuddyHost,
  type WorkbuddyInstallerOperationContext,
} from './workbuddy/registration-ops.js';
import {
  removeLegacyPdOwnedUserMcpEntry,
  workbuddyRecallSubstituteBlocker,
} from './workbuddy/legacy-mcp-cleanup.js';

export {
  WORKBUDDY_PLUGIN_NAME,
  WORKBUDDY_MARKETPLACE_NAME,
  WORKBUDDY_PLUGIN_KEY,
  WORKBUDDY_ENGINE_RELATIVE,
  resolveWorkbuddyPaths,
  workbuddyEngineCandidateRoots,
  resolveWorkbuddyEnginePath,
  readHostJsonFile,
  writeHostJsonFileProtected,
} from './workbuddy/paths-and-json.js';
export type {
  WorkbuddyCommandResult,
  WorkbuddyCommandOptions,
  WorkbuddyHostInstallerDeps,
  WorkbuddyPaths,
  JsonFileRead,
} from './workbuddy/paths-and-json.js';
export {
  findWorkbuddyPluginPayload,
  mergeWorkbuddyIntoInstallManifest,
} from './workbuddy/payload-and-manifest.js';
export type { WorkbuddyPluginPayload } from './workbuddy/payload-and-manifest.js';
export {
  ensureWorkbuddyGovernanceEnabled,
  readWorkbuddyPluginState,
  readWorkbuddyHostState,
  describeGovernanceDefaults,
  setWorkbuddyFeatureFlag,
  setWorkbuddyGovernanceFlag,
  readWorkbuddyGovernanceFlagOverride,
} from './workbuddy/governance-config.js';
export type { FlagOverrideResult } from './workbuddy/governance-config.js';
export { runWorkbuddyEarlyPreflight } from './workbuddy/preflight-and-registration.js';
export type {
  WorkbuddyDetectDetails,
  WorkbuddyEarlyPreflightDeps,
  WorkbuddyEarlyPreflight,
} from './workbuddy/preflight-and-registration.js';

export class WorkBuddyHostInstaller implements HostInstaller {
  readonly hostId = 'workbuddy';

  private readonly deps: Required<WorkbuddyHostInstallerDeps>;

  constructor(deps: WorkbuddyHostInstallerDeps = {}) {
    const homeDir = deps.homeDir ?? getHomeDir;
    this.deps = {
      homeDir,
      enginePath: deps.enginePath ?? resolveWorkbuddyEnginePath,
      pdCliEntry: deps.pdCliEntry ?? (() => {
        // install-layout SSoT: the shared runtime pd-cli the main installer
        // deploys and invokes (getInstallLayoutPaths(home).pdCliDir).
        const entry = path.join(getInstallLayoutPaths(homeDir()).pdCliDir, 'dist', 'index.js');
        return existsSync(entry) ? entry : undefined;
      }),
      backupCopyDir: deps.backupCopyDir ?? cpSync,
      atomicReplaceConfig: deps.atomicReplaceConfig ?? atomicReplaceTextFile,
      beforeCompensation: deps.beforeCompensation ?? (() => undefined),
      cacheRollbackOps: deps.cacheRollbackOps ?? { copyDir: cpSync, rename: renameSync },
      runCommand: deps.runCommand ?? ((file, args, opts) => {
        const result = spawnSync(file, [...args], {
          encoding: 'utf-8',
          timeout: opts?.timeoutMs ?? ENGINE_COMMAND_TIMEOUT_MS,
          windowsHide: true,
          ...(opts?.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
        });
        return {
          status: result.status,
          stdout: typeof result.stdout === 'string' ? result.stdout : '',
          stderr: typeof result.stderr === 'string' ? result.stderr : '',
          error: result.error instanceof Error ? result.error.message : result.error !== undefined ? String(result.error) : undefined,
        };
      }),
    };
  }

  private paths(): WorkbuddyPaths {
    return resolveWorkbuddyPaths(this.deps.homeDir());
  }

  /**
   * Run `node <engine> <args>`; returns undefined when the invocation itself
   * failed.
   *
   * S2 (review 2026-10-13): every engine command is pinned to the DECLARED
   * config root by injecting BOTH isolation variables (the Phase 0 P0
   * recipe). The real engine prefers CODEBUDDY_CONFIG_DIR; without the
   * injection it registered into ~/.codebuddy / a pre-existing CodeBuddy root
   * while this installer verified the declared WorkBuddy root — command
   * success and target registration diverged. WORKBUDDY_CONFIG_DIR is
   * injected as well so engine versions that honor the WorkBuddy-scoped
   * variable stay on the same root.
   */
  private runEngine(args: readonly string[]): WorkbuddyCommandResult & { engine: string } | undefined {
    const engine = this.deps.enginePath();
    if (engine === undefined) return undefined;
    const {configDir} = this.paths();
    const result = this.deps.runCommand(process.execPath, [engine, ...args], {
      env: {
        CODEBUDDY_CONFIG_DIR: configDir,
        WORKBUDDY_CONFIG_DIR: configDir,
      },
    });
    return { ...result, engine };
  }

  // ── Preconditions ──────────────────────────────────────────────────────────

  /** Hooks run via `node` on PATH through Git Bash (frozen hook-runtime-contract shellAndRuntime). */
  private preflightRuntime(): { ok: true } | { ok: false; reason: string; nextAction: string } {
    const nodeCheck = this.deps.runCommand('node', ['--version'], { timeoutMs: 15_000 });
    if (nodeCheck.status !== 0) {
      return {
        ok: false,
        reason: `node_not_available: WorkBuddy command hooks start with "node" resolved from PATH, but invoking it failed (${nodeCheck.error ?? `exit ${nodeCheck.status}`}). PD cannot install a hook chain that would never start.`,
        nextAction: 'Install Node.js (>= 20) and make "node" resolvable on PATH, then re-run the installer.',
      };
    }
    if (process.platform === 'win32') {
      const bashCheck = this.deps.runCommand('bash', ['-c', 'exit 0'], { timeoutMs: 15_000 });
      if (bashCheck.status !== 0) {
        return { ok: false, ...gitBashUnavailableReason(bashCheck.error ?? `exit ${bashCheck.status}`) };
      }
    }
    return { ok: true };
  }

  // ─── install ──────────────────────────────────────────────────────────────

  async install(ctx: HostInstallContext): Promise<HostInstallResult> {
    const p = this.paths();
    const details = this.detectDetails();

    // 1. Preflight: host presence + hook runtime prerequisites.
    if (!details.hostFound && !details.engineFound) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: 'workbuddy_host_not_found: neither a WorkBuddy config directory nor the WorkBuddy engine was found on this machine.',
        nextAction: 'Install WorkBuddy Desktop (the engine ships inside it), start it once, then re-run: npx create-principles-disciple --host workbuddy.',
      };
    }
    const runtime = this.preflightRuntime();
    if (!runtime.ok) {
      return { success: false, hostId: this.hostId, configPath: p.settingsPath, configAction: 'skipped', reason: runtime.reason, nextAction: runtime.nextAction };
    }

    // 2. Preflight the host JSON files BEFORE any write: a malformed
    //    settings.json / installed_plugins.json must stop the install with
    //    ZERO side effects (rc-3) — not fail halfway after the marketplace
    //    dir was already materialized.
    const settingsPre = readHostJsonFile(p.settingsPath);
    if (!settingsPre.ok) {
      return { success: false, hostId: this.hostId, configPath: p.settingsPath, configAction: 'skipped', reason: settingsPre.reason, nextAction: settingsPre.nextAction };
    }
    const registryPre = readHostJsonFile(p.registryPath);
    if (!registryPre.ok) {
      return { success: false, hostId: this.hostId, configPath: p.settingsPath, configAction: 'skipped', reason: registryPre.reason, nextAction: registryPre.nextAction };
    }

    // 3. Locate the bundled plugin skeleton (adapter payload).
    const payloadFind = findWorkbuddyPluginPayload(ctx.pluginDir, p.runtimeAdapterDir);
    if (!payloadFind.payload) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: payloadFind.reason ?? 'workbuddy_adapter_payload_missing',
        nextAction: 'Update the installer (npx create-principles-disciple@latest) — this build does not carry the @principles/workbuddy-adapter component.',
      };
    }
    const {payload} = payloadFind;

    // 3b. SPEC §7.5/§11.3: a same-name user-level MCP server must never be
    // adopted or overwritten. The check is read-only and leaves the file alone.
    //
    // PRI-1249: a PROVEN foreign entry (`conflict`) always stops the install.
    // An entry whose ownership cannot be proven (`unverifiable` — in practice a
    // dead absolute `mcp/launcher.cjs` left behind by an older registration)
    // used to stop it too, and because `writeWorkbuddyMcpBinding` runs later in
    // this method, a host that was ALREADY installed could never be re-bound to
    // a new shared runtime: the launcher then failed closed forever with
    // `binding_version_mismatch`, and every official remedy (install / update /
    // repair) re-hit this same gate.
    //
    // The deadlock only exists for hosts PD has already bound, so only those
    // are allowed past an unprovable entry. A first registration keeps Gate 4's
    // hard stop: there the entry may belong to someone else entirely.
    //
    // "Already bound" must be read from a fact this run does NOT destroy:
    // `materializeMarketplace()` wipes the marketplace payload before copying,
    // so a copy failure would erase the binding that authorises the retry and
    // re-create the very deadlock this fix removes. The host's own registration
    // record survives that, so either signal counts.
    //
    // Why proceeding is not a user-config write AT THIS GATE: the conflict
    // classifier is read-only, so the bytes stay identical whether the install
    // proceeds or not here (the test asserts the sha256). A separate,
    // ownership-proven legacy cleanup (step 3c, `removeLegacyPdOwnedUserMcpEntry`)
    // may later strip a PD-owned `pd-recall` entry — never another server's.
    const pdMcpBindingPresent = existsSync(path.join(p.marketplaceRoot, WORKBUDDY_PLUGIN_NAME, 'mcp-binding.json'));
    const pdAlreadyInstalledForHost = pdMcpBindingPresent || details.registered;
    const mcpRegistration = checkMcpRegistrationConflict('workbuddy', {
      homeDir: this.deps.homeDir(),
      workbuddyConfigDir: p.configDir,
      // Ownership is proven by the payload PD ships OR by launcher content
      // stamps — never by the `mcp/launcher.cjs` file NAME alone.
      pdLauncherRoots: [payload.pluginDir],
    });
    if (!mcpRegistration.ok && (mcpRegistration.kind === 'conflict' || !pdAlreadyInstalledForHost)) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: mcpRegistration.reason,
        nextAction: mcpRegistration.nextAction,
      };
    }
    // Not a failure: this host already carries a PD MCP payload, and PD writes
    // none of that user file. The Owner still needs the exact path and the
    // recovery step (rc-9: reason + nextAction, never a bare "something was odd").
    const mcpRegistrationWarning = mcpRegistration.ok
      ? undefined
      : `${mcpRegistration.reason} PD left that entry untouched and continued so this host is not left bound to the previous MCP server version. ${mcpRegistration.nextAction}`;

    // 3c. Legacy USER-level entry migration runs POST-COMMIT (step 9, review
    //    2026-11-22): deleting the entry here would leave it unrestored when a
    //    later stage fails — the install transaction only snapshots PD-owned
    //    targets — and would strip the only working pd-recall on a host whose
    //    plugin ends up disabled. The read-only ownership gate above stays the
    //    precondition; the deletion itself belongs to the commit-aftermath
    //    stage, next to the legacy skill cleanup.

    // 4. Materialize the PD-owned marketplace (source stays inside its root).
    try {
      materializeMarketplace(p.marketplaceRoot, payload.pluginDir);
    } catch (error) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: `workbuddy_marketplace_write_failed: ${error instanceof Error ? error.message : String(error)}`,
        nextAction: `Check permissions under ${path.dirname(p.marketplaceRoot)} and re-run the installer.`,
      };
    }

    // 4b. Gate 4 (PRI-1071): bind the pd-recall MCP launcher to the frozen
    // governance workspace. Degrades to a note — the host install itself is
    // unaffected when the MCP component is missing or the write fails.
    const mcpBinding = writeWorkbuddyMcpBinding(p.marketplaceRoot, this.deps.homeDir());

    // 5. Register: engine commands first; observable direct-write fallback.
    //    2026-11-07: before this FIRST host-visible mutation the install
    //    transaction snapshots every PD-owned mutation target; a failure in
    //    any LATER stage compensates in reverse order (see
    //    compensateWorkbuddyInstall). Registration-internal failures keep
    //    their own established rollback (directWriteRegistration).
    //    2026-11-08 P1: opening the transaction can itself refuse the
    //    upgrade — a pre-existing cache whose backup cannot be proven
    //    restorable aborts the install BEFORE any cache replacement.
    const atomicReplaceConfig = this.deps.atomicReplaceConfig ?? atomicReplaceTextFile;
    const opened = openWorkbuddyInstallTxn(p, payload.version, {
      copyDir: this.deps.backupCopyDir,
      atomicReplace: atomicReplaceConfig,
      cacheOps: this.deps.cacheRollbackOps,
    });
    if (!opened.ok) {
      // Zero mutations so far (snapshots are read-only; the unusable backup
      // copy was already cleaned up inside the opener) — report and stop.
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: opened.reason,
        nextAction: opened.nextAction,
      };
    }
    const { txn } = opened;

    // Compensated failure: roll this transaction back, then report the
    // original cause TOGETHER WITH the verified rollback outcome (rc-9:
    // "restored" is only claimed after real state verification).
    // `unprovenRegistration` forces an honest partial-rollback verdict when
    // the post-registration baselines could not be pinned.
    const compensated = (
      cause: { reason: string; nextAction: string },
      settingsAction: 'created' | 'updated' | 'preserved',
      unprovenRegistration?: string,
    ): HostInstallResult => {
      // Deterministic non-cooperating host/Owner write seam: lands AFTER the
      // install stages and BEFORE the first rollback read (concurrency tests).
      try { this.deps.beforeCompensation?.(); } catch { /* seam must not mask the real rollback */ }
      const rollback = compensateWorkbuddyInstall(txn, unprovenRegistration);
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: settingsAction,
        reason: cause.reason + ' ' + rollback.summary + ' ' + rollback.governanceNote,
        nextAction: rollback.complete ? cause.nextAction : rollback.nextAction,
      };
    };

    const registration = registerWorkbuddyPlugin(this.operationContext(), details, { version: payload.version, defaultEnabled: payload.defaultEnabled });
    if (!registration.ok) {
      if (registration.committed === true) {
        // Engine registration already COMMITTED before a later engine-stage
        // read/write failed (review #13). Pin what is on disk, then run the
        // protected compensation instead of keeping a half-installed plugin.
        let unproven: string | undefined;
        try { captureWorkbuddyPostRegistration(txn, p, 'engine'); }
        catch { unproven = 'engine registration committed but its post-registration state could not be pinned; manual reconciliation is required'; }
        return compensated(registration, registration.settingsAction ?? 'updated', unproven);
      }
      // Registration-internal failures ran their own established rollback
      // (directWriteRegistration). The transaction never started mutating —
      // discard the evidence copy so this attempt leaves no residue.
      if (txn.cacheBackupDir !== undefined) {
        try { rmSync(txn.cacheBackupDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: registration.reason,
        nextAction: registration.nextAction,
      };
    }
    try {
      captureWorkbuddyPostRegistration(txn, p, registration.mode);
    } catch (error) {
      // Missing/opaque post-registration evidence must not silently proceed:
      // registration may have changed files but their new ownership is unproven.
      // Force an incomplete verdict (which KEEPS all recovery evidence).
      return compensated({
        reason: 'workbuddy_registration_snapshot_failed: could not verify post-registration state (' +
          (error instanceof Error ? error.message : String(error)) + ').',
        nextAction: 'Inspect WorkBuddy settings, registry and plugin cache; do not assume registration was rolled back.',
      }, registration.settingsAction,
        'post-registration state could not be pinned; registration rollback is UNPROVEN');
    }

    // 6. Initialize the governance workspace (OD-07 explicit creation) with
    //    the FULL loader-valid state the hook/console/worker chain reads:
    //    .pd/config.yaml, .pd/state.db and the canonical .state/trajectory.db
    //    schema. Review 2026-10-13 R1: this step previously only mkdir'd the
    //    directory, so install reported success while the hook chain saw an
    //    uninitialized workspace.
    const governanceConfigPath = path.join(p.governanceDir, '.pd', 'config.yaml');
    // A governance workspace that existed BEFORE this install but had no
    // config.yaml gets one created here. That file is a real PD write and MUST
    // enter the transaction: otherwise a later-stage failure leaves it behind
    // while the report claims the workspace was untouched (review #14).
    const recordGovernanceInitWrite = (): void => {
      const before = txn.fileSnapshots.get(governanceConfigPath);
      if (before === undefined || before.existed) return;
      const after = snapshotWorkbuddyFile(governanceConfigPath);
      if (after.existed && after.bytes !== undefined) {
        recordWorkbuddyTxnWrite(txn, governanceConfigPath, after.bytes);
      }
    };
    const governance = initializeWorkbuddyGovernanceWorkspace(this.operationContext(), p.governanceDir, atomicReplaceConfig);
    if (!governance.ok) {
      // B2 row 2: a governance-init failure must not strand the just-completed
      // registration — restore the pre-registration host state. Even a failed
      // initializer may have created the config before failing on the DB step.
      recordGovernanceInitWrite();
      return compensated(governance, registration.settingsAction);
    }
    recordGovernanceInitWrite();

    // 6.5 Round-3 remediation P1: the install-collected LLM runtime profile
    //     (--provider/--api-key-env/--model) is GOVERNANCE state for this
    //     host — it must land in the governance workspace config the
    //     worker/console/hook chain actually reads. (The main installer no
    //     longer writes it into the project config.yaml for this host, so
    //     this is the single writer — no second truth.) Without a profile the
    //     governance config keeps its runtime-init default untouched.
    //     Round-4 S1/S2: the applied result carries the model actually
    //     written (explicit / preserved / per-provider default) and the
    //     agents whose explicit bindings still resolve elsewhere — both are
    //     reported on the installer result surface, never silently smoothed.
    let profileNote = '';
    let profilePendingAgents: string[] = [];
    if (ctx.runtimeProfile) {
      const applied = applyWorkbuddyGovernanceRuntimeProfile(p.governanceDir, ctx.runtimeProfile, atomicReplaceConfig);
      if (!applied.ok) {
        // A committed rename + failed temp cleanup IS a write. Register the
        // bytes that are already live BEFORE compensating (P1: never let a
        // changed config be missing from the transaction record).
        if (applied.committed === true && applied.configPath !== undefined && applied.writtenContent !== undefined) {
          recordWorkbuddyTxnWrite(txn, applied.configPath, applied.writtenContent);
        }
        return compensated(applied, registration.settingsAction);
      }
      recordWorkbuddyTxnWrite(txn, applied.configPath, snapshotWorkbuddyFile(applied.configPath).bytes ?? applied.writtenContent);
      profileNote = ` LLM runtime profile '${applied.profileId}' (provider ${ctx.runtimeProfile.provider}, model ${applied.model}) written to ${applied.configPath}.`;
      if (applied.pendingAgents.length > 0) {
        profilePendingAgents = applied.pendingAgents;
        profileNote += ` Learning agent(s) ${applied.pendingAgents.join(', ')} still bound to their explicit runtime profiles — they keep resolving to their current runtime, not '${applied.profileId}'.`;
      }
    }

    // 7. Record host + governance workspace in the install manifest (set union).
    const manifest = mergeWorkbuddyIntoInstallManifest(p.installManifestPath, p.governanceDir, atomicReplaceConfig);
    if (!manifest.ok) {
      // The rename may have committed while temp-dir cleanup failed. Those
      // bytes ARE live: register them so the reverse-order restore removes
      // the new manifest instead of reporting a clean rollback (review #12).
      if (manifest.committed === true && manifest.writtenContent !== undefined) {
        recordWorkbuddyTxnWrite(txn, p.installManifestPath, manifest.writtenContent);
      }
      return compensated(manifest, registration.settingsAction);
    }
    recordWorkbuddyTxnWrite(txn, p.installManifestPath, snapshotWorkbuddyFile(p.installManifestPath).bytes ?? manifest.writtenContent);

    // 8. Install ⇒ governance ON by default (PRI-1064, Owner directive
    //    2026-10-31): the ONLY preserved-off state is an explicit opt-out the
    //    Owner wrote (enabled: false). Sparse/legacy configs left OFF by a
    //    failed install round are turned ON here — an install that ends with
    //    every hook skipping (host.workbuddy_disabled) is the P1 defect this
    //    replaces. The summary line below always states the effective state.
    const governanceConfigExists = existsSync(governanceConfigPath);
    const governanceDefaults = governanceConfigExists
      ? ensureWorkbuddyGovernanceEnabled(p.governanceDir, { atomicReplace: atomicReplaceConfig })
      : null;
    if (governanceDefaults !== null && !governanceDefaults.ok) {
      // B2 row 5: a governance-flag failure compensates EVERYTHING this
      // transaction changed, in reverse order. A committed-cleanup failure is
      // a real write and must be registered first.
      if (governanceDefaults.committed === true && governanceDefaults.configPath !== undefined && governanceDefaults.writtenContent !== undefined) {
        recordWorkbuddyTxnWrite(txn, governanceDefaults.configPath, governanceDefaults.writtenContent);
      }
      return compensated(governanceDefaults, registration.settingsAction);
    }
    // Only an ACTUAL change enters the transaction. An already-correct config
    // is byte-identical and must never be attributed to PD (an Owner edit in
    // the meantime would otherwise be clobbered by the rollback).
    if (governanceDefaults !== null && governanceDefaults.changed && governanceDefaults.configPath !== undefined) {
      recordWorkbuddyTxnWrite(txn, governanceDefaults.configPath, snapshotWorkbuddyFile(governanceDefaults.configPath).bytes ?? governanceDefaults.writtenContent ?? '');
    }
    // The install has committed: the transaction evidence copy is stale —
    // discard it so a successful install leaves no residue.
    if (txn.cacheBackupDir !== undefined) {
      try { rmSync(txn.cacheBackupDir, { recursive: true, force: true }); } catch { /* best effort; a locked copy is inert */ }
    }
    const governanceDefaultsNote = describeGovernanceDefaults(governanceDefaults, p.governanceDir);
    const effectiveNote = 'Registration takes effect in NEW WorkBuddy sessions (or /reload-plugins in a running CLI session).';
    // Round-4 S1: honest pending-config surface — legacy init rows and Owner
    // rows are kept (no silent override); the rebind path is stated, never
    // executed behind the Owner's back.
    const pendingRebindNote = profilePendingAgents.length > 0
      ? ` Pending config: agent(s) ${profilePendingAgents.join(', ')} still bind to their explicit runtime profiles; to rebind them to the install profile, set internalAgents.agents.<name>.runtimeProfile to '${GOVERNANCE_PROFILE_ID}' (or remove the per-agent runtimeProfile row so they inherit internalAgents.defaultRuntime) in ${path.join(p.governanceDir, '.pd', 'config.yaml')}.`
      : '';
    // 9. Legacy USER-level entry migration — POST-COMMIT (review 2026-11-22
    //    R1/R2). Before the plugin-bundled `.mcp.json` became the only source,
    //    PD also registered a USER-level `<config>/mcp.json` entry. That origin
    //    is a DIFFERENT MCP origin: it requires a manual trust decision and
    //    duplicates the plugin's own server in the MCP list, so an upgraded
    //    machine would still look broken. The removal runs only here — never
    //    inside the transaction — so a rolled-back install keeps the file
    //    byte-identical, and only when the plugin-side replacement is PROVEN
    //    usable; otherwise the old entry stays and the reason is reported (PD
    //    never flips the Owner's enablement behind their back).
    let legacyUserMcpCleanup: string | undefined;
    if (mcpRegistration.ok && mcpRegistration.state === 'pd_owned') {
      const substituteBlocker = workbuddyRecallSubstituteBlocker(this.operationContext(), mcpBinding);
      if (substituteBlocker === undefined) {
        const cleanup = removeLegacyPdOwnedUserMcpEntry(this.operationContext(), [payload.pluginDir]);
        if (cleanup.ok) {
          if (cleanup.removed) {
            legacyUserMcpCleanup =
              `Removed the legacy user-level "${PD_MCP_SERVER_NAME}" entry from ${path.join(p.configDir, 'mcp.json')} ` +
              `(backup: ${cleanup.backupPath}). The plugin's bundled .mcp.json is the single MCP source now.`;
          }
        } else {
          legacyUserMcpCleanup = `${cleanup.reason} ${cleanup.nextAction}`;
        }
      } else {
        legacyUserMcpCleanup = substituteBlocker;
      }
    }
    const installWarnings = [
      ...(mcpRegistrationWarning === undefined ? [] : [mcpRegistrationWarning]),
      ...(legacyUserMcpCleanup === undefined ? [] : [legacyUserMcpCleanup]),
    ];
    return {
      success: true,
      hostId: this.hostId,
      workspaceDir: p.governanceDir,
      configPath: p.settingsPath,
      configAction: registration.settingsAction,
      warnings: installWarnings.length > 0 ? installWarnings : undefined,
      pluginState: this.readInstalledPluginState(),
      governance: governanceDefaults === null
        ? undefined
        : {
            enabled: !governanceDefaults.hostExplicitOff,
            explicitOptOut: governanceDefaults.hostExplicitOff,
            // Read back from the config after the migration (OFF by contract),
            // never inferred from the Owner opt-out flag.
            keywordPainEnabled: governanceDefaults.keywordPainEnabled,
            configPath: governanceDefaults.configPath,
          },
      reason: `Registered ${WORKBUDDY_PLUGIN_KEY} via ${registration.mode}${registration.mode === 'engine' ? '' : ` (engine unreachable: ${registration.engineNote})`}. Governance workspace initialized at ${p.governanceDir}${governance.dbInit === 'skipped' ? ` (${governance.note})` : ''}.${profileNote}${governanceDefaultsNote}${mcpBinding.ok ? ' pd-recall MCP binding written.' : ` pd-recall MCP binding skipped (${mcpBinding.reason ?? 'unknown'}).`}`,
      // PRI-1063 copy (single-line flat-key flow mapping) carried over from
      // main; the "Existing workspaces retain their prior settings" sentence is
      // deliberately dropped — PRI-1064 turns governance ON for those
      // workspaces, so keeping it would state the opposite of what happens.
      nextAction: `${effectiveNote}${governance.dbInit === 'skipped' ? ` After the install, run "pd runtime init --workspace ${p.governanceDir}" to create the governance databases.` : ''} To disable, edit ${path.join(p.governanceDir, '.pd', 'config.yaml')} — each flag id is ONE flat key (not nested). In the existing "features:" block set host.workbuddy: {enabled: false} to disable all WorkBuddy governance. Automatic Pain detection is unavailable in WorkBuddy; record pain only through the explicit "PD记录痛苦：" prefix.${pendingRebindNote}`,
    };
  }

  private operationContext(): WorkbuddyInstallerOperationContext {
    return {
      hostId: this.hostId,
      deps: this.deps,
      paths: () => this.paths(),
      detectDetails: () => this.detectDetails(),
      runEngine: (args) => this.runEngine(args),
      readInstalledPluginState: () => this.readInstalledPluginState(),
    };
  }

  /**
   * Read the two INDEPENDENT post-install facts straight from the host:
   *   - registration  → installed_plugins.json (host registry);
   *   - enablement    → settings.json enabledPlugins[our key].
   * Neither may be inferred from the other, from the governance flag, or from
   * the engine's exit status. An unreadable registry must NOT be reported as
   * "installed" (rc-9).
   */
  private readInstalledPluginState(): HostPluginStateSummary {
    return readWorkbuddyPluginState(this.paths());
  }

  // ─── enable / disable (explicit, user-visible — OD-03) ─────────────────────

  /** Human-readable preview of exactly what enabling will change (shown BEFORE any write). */
  describeGovernanceEnable(): { flag: 'host.workbuddy'; configPath: string; value: boolean; takesEffect: string } {
    const p = this.paths();
    return {
      flag: 'host.workbuddy',
      configPath: path.join(p.governanceDir, '.pd', 'config.yaml'),
      value: true,
      takesEffect: 'next hook invocation (hooks read the flag fresh per event)',
    };
  }

  /** Explicit enable of PD governance (install never calls this). */
  enableGovernance(): FlagOverrideResult {
    const p = this.paths();
    return setWorkbuddyGovernanceFlag(p.governanceDir, true);
  }

  /** Explicit disable of PD governance (reversible rollback path). */
  disableGovernance(): FlagOverrideResult {
    const p = this.paths();
    return setWorkbuddyGovernanceFlag(p.governanceDir, false);
  }

  // ─── uninstall ────────────────────────────────────────────────────────────

  async uninstall(_ctx: HostUninstallContext): Promise<HostUninstallResult> {
    return uninstallWorkbuddyHost(this.operationContext(), _ctx);
  }

  // ─── detect ───────────────────────────────────────────────────────────────

  detect(): HostDetectResult {
    return this.detectDetails();
  }

  /** Detailed detect: install presence vs host discovery vs registration vs enablement vs runtime reachability. */
  detectDetails(): WorkbuddyDetectDetails {
    const p = this.paths();
    const enginePath = this.deps.enginePath();
    const hostFound = existsSync(p.configDir);
    const engineFound = enginePath !== undefined;
    const settings = readHostJsonFile(p.settingsPath);
    const registry = readHostJsonFile(p.registryPath);
    let registered = false;
    if (registry.ok && registry.existed && isRecord(registry.value?.plugins)) {
      registered = Object.hasOwn(registry.value.plugins, WORKBUDDY_PLUGIN_KEY);
    }
    let pluginEnabled = false;
    if (settings.ok && settings.existed && isRecord(settings.value?.enabledPlugins)) {
      pluginEnabled = settings.value.enabledPlugins[WORKBUDDY_PLUGIN_KEY] === true;
    }
    const runtimeReachable = existsSync(path.join(p.runtimeAdapterDir, 'package.json')) && existsSync(path.join(p.runtimeAdapterDir, 'dist'));
    const governanceInitialized = existsSync(p.governanceDir);
    const installed = existsSync(p.marketplaceRoot) || registered || pluginEnabled;

    const result: WorkbuddyDetectDetails = {
      installed,
      hostFound,
      engineFound,
      ...(enginePath !== undefined ? { enginePath } : {}),
      registered,
      pluginEnabled,
      flagOverride: readWorkbuddyGovernanceFlagOverride(p.governanceDir),
      runtimeReachable,
      governanceInitialized,
      settingsExisted: settings.ok && settings.existed,
      paths: [
        { exists: hostFound, path: p.configDir, name: 'WorkBuddy config dir', type: 'dir' as const },
        { exists: engineFound, path: enginePath ?? '(engine not found)', name: 'WorkBuddy engine CLI', type: 'file' as const },
        { exists: existsSync(p.marketplaceRoot), path: p.marketplaceRoot, name: 'PD WorkBuddy marketplace (PD-owned)', type: 'dir' as const },
        { exists: registered, path: p.registryPath, name: 'installed_plugins.json carries PD registration', type: 'file' as const },
        { exists: pluginEnabled, path: p.settingsPath, name: 'settings.json enabledPlugins entry', type: 'file' as const },
        { exists: runtimeReachable, path: p.runtimeAdapterDir, name: 'PD runtime workbuddy-adapter', type: 'dir' as const },
        { exists: governanceInitialized, path: p.governanceDir, name: 'Governance workspace (OD-07)', type: 'dir' as const },
      ],
    };
    return result;
  }
}
