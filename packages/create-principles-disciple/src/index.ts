#!/usr/bin/env node
import { Command } from 'commander';
import * as path from 'path';
import * as url from 'url';
import { createRequire } from 'module';
import { realpathSync } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';
import { formatInstallerBanner, logger, setQuietMode } from './utils/logger.js';
import { runPrompts, formatHostSelection, type InstallOptions, type ServiceHostConsent } from './prompts.js';
import { install, resolveConsoleWorkspaceDir, readHostWorkspaceBinding } from './installer.js';
import { uninstall, checkInstallStatus } from './uninstaller.js';
import { checkEnvironment, detectWorkspace, inspectWorkspaceDir } from './utils/env.js';
import {
  MVP_CHANNELS,
  buildFailureOutput,
  getHomeDir,
  getInstallManifestPath,
  getConfigYamlPath,
  isValidHttpBaseUrl,
  projectPainAutomation,
  type PainAutomationProjection,
} from './mvp-config.js';
import { setLanguage, t, getLanguage, isLanguage } from './i18n.js';
import { formatHostStateSummary, buildPostInstallGuidance, formatPostInstallGuidanceLines } from './install-summary.js';
import { detectInstalledHosts, isRecordedHost, isHostSelection, isHostTarget, HOST_TARGETS, type HostSelection, type HostTarget, type RecordedHost } from './installers/index.js';
import { readWorkbuddyHostState } from './installers/workbuddy-host-installer.js';
import { readPersistedInstallHosts } from './installer/manifest-and-hosts.js';
import { isRecord } from './installer/primitives.js';
import {
  AGENT_SKILL_HOSTS,
  agentSkillStatus,
  installAgentSkill,
  uninstallAgentSkill,
  type AgentSkillHost,
} from './agent-skill.js';

export { isLanguage } from './i18n.js';

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.resolve(__dirname, '..');

// Fix-1 (P0-BUG-1): Read version from package.json instead of hardcoding.
// EP-06 (Source of Truth): package.json is the canonical version source.
// rc-2-no-as-bypass: validate the parsed JSON at runtime instead of `as` cast.
const requireFromMeta = createRequire(import.meta.url);
const pkgJson: unknown = requireFromMeta('../package.json');
if (typeof pkgJson !== 'object' || pkgJson === null) {
  throw new Error('Invalid package.json: expected an object');
}
const pkgVersionValue = Object.hasOwn(pkgJson, 'version') ? Reflect.get(pkgJson, 'version') : undefined;
if (typeof pkgVersionValue !== 'string' || pkgVersionValue.length === 0) {
  throw new Error('Invalid package.json: "version" must be a non-empty string');
}
const pkgVersion = pkgVersionValue;

type InstallerResult = Awaited<ReturnType<typeof install>>;
type InstallerHostResult = NonNullable<InstallerResult['hostResults']>[number];

/**
 * Machine-output projection of facts the host installers already returned.
 * This deliberately does not infer host loading, binding, enablement or
 * readiness: absent evidence stays absent, and manual/failed results keep
 * success=false.
 */
function projectHostInstallForJson(host: InstallerHostResult): Record<string, unknown> {
  return {
    hostId: host.hostId,
    success: host.success,
    ...(host.workspaceDir !== undefined ? { workspaceDir: host.workspaceDir } : {}),
    ...(host.configPath !== undefined ? { configPath: host.configPath } : {}),
    configAction: host.configAction,
    ...(host.pluginState !== undefined ? { pluginState: { ...host.pluginState } } : {}),
    ...(host.governance !== undefined ? { governance: { ...host.governance } } : {}),
    ...(host.manualActionRequired !== undefined ? { manualActionRequired: host.manualActionRequired } : {}),
    ...(host.reason !== undefined ? { reason: host.reason } : {}),
    nextAction: host.nextAction,
    ...(host.warnings !== undefined ? { warnings: [...host.warnings] } : {}),
  };
}

/**
 * hostResults is the production host ledger; manualActions is a partitioned
 * view of the same rows. Merge by hostId so a manual action is represented
 * exactly once even when a direct caller supplies only the partitioned view.
 */
function projectHostInstallsForJson(result: InstallerResult): Record<string, unknown>[] {
  const byHost = new Map<string, InstallerHostResult>();
  for (const host of result.hostResults ?? []) byHost.set(host.hostId, host);
  for (const host of result.manualActions ?? []) {
    if (!byHost.has(host.hostId)) byHost.set(host.hostId, host);
  }
  return [...byHost.values()].map(projectHostInstallForJson);
}

function painAutomationWorkspaceDir(result: InstallerResult, operatorWorkspaceDir: string | undefined): string {
  return operatorWorkspaceDir !== undefined && operatorWorkspaceDir.trim().length > 0
    ? operatorWorkspaceDir
    : result.workspaceDir;
}

/**
 * Workspaces whose Pain authorization the install summary must represent.
 * Host results carry the installer-proven target when Codex was redirected;
 * never re-resolve that target by guessing. The operator/console workspace is
 * retained as the fallback for hostless and legacy-shaped results.
 */
function painAutomationWorkspaceDirs(result: InstallerResult, operatorWorkspaceDir: string | undefined): string[] {
  const fallback = painAutomationWorkspaceDir(result, operatorWorkspaceDir);
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined): void => {
    if (candidate === undefined || candidate.trim().length === 0) return;
    const key = path.resolve(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(candidate);
  };
  for (const host of result.hostResults ?? []) {
    if (host.workspaceDir !== undefined) add(host.workspaceDir);
  }
  if (dirs.length === 0) add(fallback);
  // Upgrade refreshes can touch sibling host workspaces outside this run's
  // host selection. They carry installer-proven targets too, so their Pain
  // state belongs in the summary; the fallback/current workspace above stays
  // present for hostless upgrades.
  for (const host of result.hostRefreshResults ?? []) {
    if (host.success && host.workspaceDir !== undefined) add(host.workspaceDir);
  }
  return dirs;
}

export function toInstallJsonOutput(
  result: Awaited<ReturnType<typeof install>>,
  options: { operatorWorkspaceDir?: string; validatePainAutomationWithRuntime?: boolean } = {},
): Record<string, unknown> {
  // The runtime actually deployed (success, or explicit partial completion
  // with pending manual host steps) → agents get the executable checklist.
  const runtimeUsable = result.success
    || (result.manualActions !== undefined && result.manualActions.length > 0);
  const hostInstalls = runtimeUsable ? projectHostInstallsForJson(result) : undefined;
  const hostRefreshInstalls = runtimeUsable && result.hostRefreshResults !== undefined
    ? result.hostRefreshResults.map(projectHostInstallForJson)
    : undefined;
  const painAutomationDirs = painAutomationWorkspaceDirs(result, options.operatorWorkspaceDir);
  const painAutomationProjections = runtimeUsable
    ? painAutomationDirs.map((workspaceDir) => projectPainAutomation(workspaceDir, {
        validateWithInstalledRuntime: options.validatePainAutomationWithRuntime === true,
      }))
    : [];
  const operatorPainWorkspace = painAutomationWorkspaceDir(result, options.operatorWorkspaceDir);
  const selectedHostPainWorkspace = result.hostResults?.find((host) => host.workspaceDir !== undefined)?.workspaceDir;
  const primaryPainWorkspace = selectedHostPainWorkspace ?? operatorPainWorkspace;
  const painAutomation = runtimeUsable
    ? painAutomationProjections.find((projection) => path.resolve(projection.workspaceDir) === path.resolve(primaryPainWorkspace))
      ?? painAutomationProjections[0]
    : undefined;
  const painAutomationByWorkspace = runtimeUsable && painAutomationProjections.length > 1
    ? painAutomationProjections
    : undefined;
  // host=none means no NEW host was selected in this run; it is not evidence
  // that the workspace is unbound. An upgrade may refresh pre-existing sibling
  // bindings in the same transaction, so binding state stays unknown unless a
  // real host-workspace witness proves it.
  const bindingWorkspaceDir = painAutomationWorkspaceDir(result, options.operatorWorkspaceDir);
  const successfulRefreshWorkspaces = new Set(
    (result.hostRefreshResults ?? [])
      .filter((host) => host.success)
      .map((host) => host.workspaceDir)
      .filter((workspaceDir): workspaceDir is string => workspaceDir !== undefined)
      .map((workspaceDir) => path.resolve(workspaceDir)),
  );
  const workspaceHasRefreshEvidence = successfulRefreshWorkspaces.has(path.resolve(bindingWorkspaceDir));
  const hostBinding = runtimeUsable && result.hostAdapter === 'none'
    ? {
        hostAdapter: 'none',
        state: 'no_new_host_selected',
        bound: workspaceHasRefreshEvidence ? true : null,
        evidence: workspaceHasRefreshEvidence
          ? 'host=none selected no new host; a pre-existing host binding for this workspace was refreshed in this run'
          : 'host=none selected no new host; no workspace binding state was inferred from the host selection alone',
        workspaceDir: bindingWorkspaceDir,
        nextAction: workspaceHasRefreshEvidence
          ? 'Existing host binding evidence was refreshed; verify the host with the printed post-install checklist.'
          : `If this workspace has no previous host binding, run npx create-principles-disciple install --host openclaw --workspace "${bindingWorkspaceDir}" (or use --host codex / --host workbuddy)`,
      }
    : undefined;
  return {
    success: result.success,
    workspace: result.workspaceDir,
    components: result.components,
    enabledChannels: result.enabledChannels,
    verification: result.verification,
    nextAction: result.nextAction,
    // PRI-1249: `--json` runs with logger silenced, so host warnings (a
    // degradation that still ended in success) must travel in the document —
    // otherwise automation sees a clean success and the recovery step is lost.
    ...(result.hostWarnings !== undefined && result.hostWarnings.length > 0
      ? { hostWarnings: result.hostWarnings }
      : {}),
    ...(hostInstalls !== undefined ? { hostInstalls } : {}),
    ...(hostBinding !== undefined ? { hostBinding } : {}),
    ...(hostRefreshInstalls !== undefined ? { hostRefreshInstalls } : {}),
    ...(painAutomation !== undefined ? { painAutomation } : {}),
    ...(painAutomationByWorkspace !== undefined ? { painAutomationByWorkspace } : {}),
    ...(runtimeUsable
      ? {
          postInstall: buildPostInstallGuidance({
            hostResults: result.hostResults,
            manualActions: result.manualActions,
            gatewayNotice: result.gatewayNotice,
            components: result.components,
            consoleUrl: result.consoleUrl,
            operatorWorkspaceDir: options.operatorWorkspaceDir ?? '',
          }),
        }
      : {}),
    ...(result.manualActions !== undefined && result.manualActions.length > 0
      ? {
          manualActions: result.manualActions.map((hr) => ({
            hostId: hr.hostId,
            reason: hr.reason,
            nextAction: hr.nextAction,
          })),
        }
      : {}),
    // PRI-1278 Phase 5: the background-execution outcome is part of the
    // machine contract — `--json` silences the human summary, and a new user
    // must be able to see scheduler state, workspace owner and the first
    // cycle without guessing.
    ...(result.serviceHost !== undefined ? { serviceHost: result.serviceHost } : {}),
    ...(result.hostAdapter !== undefined ? { hostAdapter: result.hostAdapter } : {}),
    ...(result.success ? {} : {
      reason: result.reason,
      component: result.component,
      dependency: result.dependency,
    }),
  };
}

/**
 * PRI-1278 Phase 5 review: in INTERACTIVE mode the install mode must be chosen
 * AFTER the final host and workspace are known. Pre-filling it from the
 * pre-prompt (host-neutral) workspace made a user-selected Codex / WorkBuddy
 * workspace inherit `force` and overwrite existing files. Explicit flags still
 * win; non-interactive still needs a resolved default here.
 */
export function resolvePrePromptInstallMode(input: {
  force: boolean;
  smart: boolean;
  nonInteractive: boolean;
  workspaceInfo: { isFirstInstall: boolean };
}): 'smart' | 'force' | undefined {
  if (input.force) return 'force';
  if (input.smart) return 'smart';
  if (!input.nonInteractive) return undefined;
  return input.workspaceInfo.isFirstInstall ? 'force' : 'smart';
}

function painAutomationSourceText(source: PainAutomationProjection['signalCollection']['source']): string {
  if (source === 'registry_default') return t('pain_automation_source_registry_default');
  if (source === 'workspace_override') return t('pain_automation_source_workspace_override');
  return t('pain_automation_source_unavailable');
}

function painAutomationStateText(feature: PainAutomationProjection['signalCollection']): string {
  if (feature.enabled === null) return t('pain_automation_state_unknown');
  return feature.enabled ? t('pain_automation_state_on') : t('pain_automation_state_off');
}

/** Owner-facing three-row Pain capability block (each row is an independent fact). */
export function formatPainAutomationLines(projection: PainAutomationProjection): string[] {
  const lines = [
    '',
    t('pain_automation_title'),
    `  ${t('pain_automation_signal_collection')} ............... ${painAutomationStateText(projection.signalCollection)} (${painAutomationSourceText(projection.signalCollection.source)})`,
    `  ${t('pain_automation_auto_submission')} ............... ${painAutomationStateText(projection.automaticPainSubmission)} (${painAutomationSourceText(projection.automaticPainSubmission.source)})`,
    `  ${t('pain_automation_internalization_consumer')} ............... ${painAutomationStateText(projection.internalizationAutoConsumer)} (${painAutomationSourceText(projection.internalizationAutoConsumer.source)})`,
  ];
  if (projection.automaticPainSubmission.enabled === false) {
    lines.push(`  ${t('pain_automation_off_impact')}`);
    lines.push(`  ${t('pain_automation_enable_hint').replace('{configPath}', projection.configPath)}`);
  } else if (projection.automaticPainSubmission.enabled === null) {
    lines.push(`  ${t('pain_automation_unavailable_hint').replace('{configPath}', projection.configPath)}`);
  }
  return lines;
}

/** For a routine update prefer the actual refreshed host bindings over the neutral default project path. */
export function humanInstallWorkspaceDirs(result: InstallerResult, operatorWorkspaceDir: string, routineUpgrade: boolean): string[] {
  if (routineUpgrade) {
    const refreshed = result.hostRefreshResults?.filter(host => host.success && host.workspaceDir !== undefined)
      .map(host => host.workspaceDir).filter((workspace): workspace is string => workspace !== undefined) ?? [];
    if (refreshed.length > 0) return [...new Set(refreshed.map(workspace => path.resolve(workspace)))];
  }
  return painAutomationWorkspaceDirs(result, operatorWorkspaceDir);
}

function printPainAutomationBlocks(result: InstallerResult, operatorWorkspaceDir: string, routineUpgrade = false): void {
  const workspaceDirs = humanInstallWorkspaceDirs(result, operatorWorkspaceDir, routineUpgrade);
  for (const workspaceDir of workspaceDirs) {
    const projection = projectPainAutomation(workspaceDir, { validateWithInstalledRuntime: true });
    if (workspaceDirs.length > 1) console.log(`  ${t('pain_automation_workspace')}: ${projection.workspaceDir}`);
    for (const line of formatPainAutomationLines(projection)) console.log(line);
  }
}

export function formatHostNoneInstallLines(workspaceDir: string, refreshResults: readonly InstallerHostResult[] = []): string[] {
  if (refreshResults.some(host => host.success)) return ['', t('host_none_title'), `  ${t('host_none_refreshed')}`];
  return [
    '',
    t('host_none_title'),
    `  ${t('host_none_core_installed')}`,
    `  ${t('host_none_no_adapter')}`,
    `  ${t('host_none_waiting')}`,
    `  ${t('host_none_next').replace('{workspace}', workspaceDir)}`,
  ];
}

/**
 * PRI-1278 Phase 5: the background-execution fact block. A new user must see
 * the scheduler, the workspace owner and the first real cycle — "Install
 * complete!" alone is not evidence of a working background.
 */
interface HostPreviewRow {
  hostId: RecordedHost;
  detected: boolean;
  workspaceDir?: string;
}

/** Human-only preview. A footprint/manifest record is not evidence a host is running. */
export function formatUpgradeHostPreviewLines(rows: readonly HostPreviewRow[]): string[] {
  const lines = [t('install_upgrade_intro'), t('install_upgrade_preview')];
  if (rows.length === 0) lines.push(`  ${t('install_upgrade_no_evidence')}`);
  for (const host of rows) {
    lines.push(`  ${formatHostSelection(host.hostId, false)} — ${t(host.detected ? 'install_host_detected' : 'install_host_recorded')}`);
    lines.push(host.workspaceDir !== undefined
      ? `    ${t('existing_host_binding')}: ${host.workspaceDir}`
      : `    ${t('install_host_unverified')}`);
  }
  return lines;
}

function printUpgradeHostPreview(): void {
  try {
    const detected = detectInstalledHosts();
    const installed = new Set([...readPersistedInstallHosts().filter(isRecordedHost), ...detected.map(host => host.hostId)]);
    const rows: HostPreviewRow[] = [];
    for (const hostId of installed) {
      const found = detected.some(host => host.hostId === hostId);
      try {
        const binding = readHostWorkspaceBinding(hostId);
        rows.push({ hostId, detected: found, ...(binding.state === 'bound' ? { workspaceDir: binding.workspaceDir } : {}) });
      } catch {
        rows.push({ hostId, detected: found });
      }
    }
    for (const line of formatUpgradeHostPreviewLines(rows)) console.log(line);
  } catch {
    console.log(t('install_upgrade_intro'));
    console.log(t('install_upgrade_preview_unavailable'));
  }
}

/** Only report the actual refresh outcome, not host enablement or live hook readiness. */
export function formatHostRefreshLines(rows: readonly InstallerHostResult[] = []): string[] {
  if (rows.length === 0) return [];
  const lines = ['', t('host_refresh_label')];
  for (const row of rows) {
    const name = isRecordedHost(row.hostId) ? formatHostSelection(row.hostId, false) : row.hostId;
    lines.push(`  ${name} — ${t(row.success ? 'host_refreshed' : 'host_refresh_not_verified')}`);
    if (row.workspaceDir !== undefined) lines.push(`    ${t('existing_host_binding')}: ${row.workspaceDir}`);
    if (!row.success) {
      if (row.reason) lines.push(`    ${t('install_detail')}: ${row.reason}`);
      if (row.nextAction) lines.push(`    ${t('next_action')}: ${row.nextAction}`);
    }
  }
  return lines;
}

/** Read saved default-profile fields, not the installer's input or an inferred connection. */
export function formatModelProfileLine(workspaceDir: string): string {
  let status = 'model_profile_unknown';
  try {
    const raw: unknown = yaml.load(readFileSync(getConfigYamlPath(workspaceDir), 'utf8'), { schema: yaml.JSON_SCHEMA });
    if (isRecord(raw) && isRecord(raw.runtimeProfiles)) {
      const profile = raw.runtimeProfiles['pd.default'];
      if (profile === undefined || isRecord(profile)) {
        status = isRecord(profile) && [profile.provider, profile.model, profile.apiKeyEnv]
          .every(value => typeof value === 'string' && value.trim().length > 0)
          ? 'model_profile_existing' : 'model_profile_missing';
      }
    }
  } catch {
    // Missing/unreadable/malformed config is not evidence of a disabled model.
  }
  return `  ${t('model_profile_label')}: ${t(status)} (${workspaceDir})`;
}

/** Failed transactions may retain pre-rollback component flags; only a returned
 * deployment result (not a rollback/error result) can describe usable partial installation. */
export function isVerifiedPartialInstall(result: InstallerResult): boolean {
  return result.error === undefined && result.hostResults !== undefined && result.components.plugin === 'verified'
    && (result.components.cli === 'verified' || result.components.cli === 'verified_local_only');
}

/** Error details include the existing installer rollback result; don't lose it to reason || error. */
export function formatInstallFailureLines(result: InstallerResult): string[] {
  const lines = [`${t('install_failed')}: ${result.reason ?? result.error ?? t('install_detail')}`];
  if (result.error !== undefined && result.error !== result.reason && result.reason !== undefined) {
    lines.push(`  ${t('install_detail')}: ${result.error}`);
  }
  if (result.nextAction) lines.push(`  ${t('next_action')}: ${result.nextAction}`);
  return lines;
}

function printServiceHostSummary(serviceHost: NonNullable<Awaited<ReturnType<typeof install>>['serviceHost']>): void {
  console.log();
  console.log(t('background_execution_title'));
  console.log(`  ${t('background_scheduler')} ...................... ${serviceHost.scheduler.state}${serviceHost.scheduler.registered === true ? ' (registered)' : ''}${serviceHost.scheduler.enabled === true ? ', enabled' : ''}`);
  console.log(`  ${t('background_trigger_interval')} ............... ${serviceHost.scheduler.triggerIntervalMs ?? 'unknown'} ms`);
  if (serviceHost.provisioning !== null) {
    for (const target of serviceHost.provisioning.targets) {
      const p = target.outcome;
      console.log(`  ${t('background_workspace_owner')} ................ ${target.workspaceDir}`);
      console.log(`    owner=${p.ownershipAfter}${p.generation !== null ? ` (generation ${p.generation})` : ''}; adapter=${target.host === 'none' ? 'none — waiting_for_host_binding' : target.host}; readiness=${p.readiness}`);
      const cycle = p.firstCycle.attempted
        ? (p.firstCycle.ok
            ? `completed (executed=${p.firstCycle.executed}, progressed=${p.firstCycle.progressed})`
            : `not completed (${p.firstCycle.reason ?? p.firstCycle.outcome ?? 'unknown'})`)
        : t('background_not_attempted');
      console.log(`    first cycle: ${cycle}${p.pendingProvisioning === true ? ' (PENDING provisioning)' : ''}`);
      if (p.evidencePath !== undefined) console.log(`    evidence: ${p.evidencePath}`);
    }
  } else {
    console.log(`  ${t('background_workspace_owner')} ................ ${serviceHost.freshInstall ? t('background_not_provisioned') : t('background_unchanged')}`);
  }
  for (const warning of serviceHost.scheduler.warnings) console.log(`  ! ${warning}`);
  if (serviceHost.provisioning !== null) {
    for (const target of serviceHost.provisioning.targets) {
      for (const warning of target.outcome.warnings) console.log(`  ! ${warning}`);
    }
  }
  console.log(`  ${t('background_next')} ........................... ${serviceHost.nextAction}`);
}

async function runInstall(options: Record<string, unknown>): Promise<void> {
  const jsonMode = options.json === true;

  if (!isLanguage(options.lang)) {
    if (jsonMode) {
      console.log(JSON.stringify(buildFailureOutput(
        'invalid_language',
        `--lang must be 'zh' or 'en', got: ${JSON.stringify(options.lang)}. Next: re-run with --lang zh or --lang en`,
      ), null, 2));
    } else {
      logger.error(`--lang must be 'zh' or 'en', got: ${JSON.stringify(options.lang)}`);
      logger.info(`${t('next_action')}: re-run with --lang zh or --lang en`);
    }
    process.exit(1);
    return;
  }

  setLanguage(options.lang);

  // PRI-1278 Phase 5: host ADAPTER selection is independent of the PD-owned
  // background Service Host. There is NO OpenClaw default — omitting --host
  // installs no host adapter (Service-Host-only) instead of silently attaching
  // OpenClaw. Interactive mode prompts; non-interactive uses 'none'.
  const rawHost = options.host;
  if (rawHost !== undefined && !isHostSelection(rawHost)) {
    if (jsonMode) {
      console.log(JSON.stringify(buildFailureOutput(
        'invalid_host',
        `--host must be one of: none, openclaw, codex, workbuddy, all. Got: ${JSON.stringify(rawHost)}. Next: re-run with --host codex (or --host none for a Service-Host-only install)`,
      ), null, 2));
    } else {
      logger.error(`--host must be one of: none, openclaw, codex, workbuddy, all. Got: ${JSON.stringify(rawHost)}`);
      logger.info('Next: re-run with --host codex, --host workbuddy, --host openclaw, or --host none');
    }
    process.exit(1);
    return;
  }
  const requestedHost: HostSelection | undefined = rawHost;
  // The pre-prompt detection must follow the requested host; an unspecified
  // host is the neutral Service-Host-only context (never OpenClaw).
  const host = requestedHost ?? 'none';

  if (jsonMode) {
    setQuietMode(true);
  }

  if (!jsonMode) {
    console.log(formatInstallerBanner(pkgVersion));
    console.log();
  }

  const env = checkEnvironment();

  if (!env.hasNode) {
    if (jsonMode) {
      console.log(JSON.stringify(buildFailureOutput('node_not_found', 'Install Node.js >= 22 and retry'), null, 2));
    } else {
      logger.error(t('node_required'));
    }
    process.exit(1);
    return;
  }

  if (!env.isNodeSupported) {
    const nextAction = `Install Node.js >= 22 and retry. Detected: ${env.nodeVersion ?? 'unknown'}`;
    if (jsonMode) {
      console.log(JSON.stringify({
        ...buildFailureOutput('node_version_unsupported', nextAction),
        detectedVersion: env.nodeVersion,
      }, null, 2));
    } else {
      logger.error(t('node_version_unsupported'));
      logger.info(`${t('next_action')}: ${nextAction}`);
    }
    process.exit(1);
    return;
  }

  if (!jsonMode) {
    logger.success(`Node.js ${env.nodeVersion}`);
  }

  // ADR-0020: OpenClaw check is only required when host includes 'openclaw'.
  // For --host codex, the operator may not have OpenClaw installed at all.
  const needsOpenClaw = host === 'openclaw' || host === 'all';
  if (needsOpenClaw && !env.hasOpenClaw) {
    if (jsonMode) {
      console.log(JSON.stringify(buildFailureOutput(
        'openclaw_not_found',
        `${t('openclaw_required')} ${t('openclaw_install_hint')} | ${t('next_action')}: ${t('openclaw_rerun_hint')} or use --host codex to skip OpenClaw`,
      ), null, 2));
    } else {
      logger.error(`\u274C ${t('openclaw_required')}`);
      logger.info(`   ${t('openclaw_install_hint')}`);
      logger.info(`   ${t('next_action')}: ${t('openclaw_rerun_hint')} or use --host codex to skip OpenClaw`);
    }
    process.exit(1);
    return;
  }

  if (!jsonMode && needsOpenClaw) {
    logger.success(`OpenClaw ${env.openclawVersion}`);
  }


  // PRI-1278 Phase 5: --json alone means "non-interactive", NOT "accept the
  // recommended defaults". Accepting a persistent OS scheduler trigger requires
  // an explicit consent source (--yes, --enable-service-host, or interactive).
  const freshInstall = !existsSync(getInstallManifestPath());
  if (!jsonMode) {
    if (freshInstall) console.log(t('install_fresh_intro'));
    else printUpgradeHostPreview();
  }

  // PRI-1247: detection is host-aware. `--host codex` must not inherit the
  // OpenClaw-oriented environment/default workspace candidates.
  const workspaceInfo = detectWorkspace({ host });

  const cliOptions: Partial<InstallOptions> = {
    language: options.lang,
    workspaceDir: typeof options.workspace === 'string' ? options.workspace : undefined,
    // undefined keeps the interactive prompt; non-interactive resolves 'none'.
    host: requestedHost,
    stopGateway: options.stopGateway === true,
    freshInstall,
    // PRI-1281 Phase 3 / PRI-1278 Phase 5: explicit scheduler consent flags.
    registerServiceHost: options.enableServiceHost === true || options.registerServiceHost === true,
    enableServiceHost: options.enableServiceHost === true,
    disableServiceHost: options.serviceHost === false,
  };

  const nonInteractive = options.nonInteractive === true || options.yes === true || jsonMode;

  const prePromptMode = resolvePrePromptInstallMode({
    force: options.force === true,
    smart: options.smart === true,
    nonInteractive,
    // PRI-1278 Phase 5 review: an explicit --workspace is the directory the
    // installer will actually write to. Deriving mode from the host's DETECTED
    // default let that other directory's emptiness pick `force` for this one.
    workspaceInfo: typeof options.workspace === 'string' && options.workspace.trim().length > 0
      ? inspectWorkspaceDir(options.workspace)
      : workspaceInfo,
  });
  if (prePromptMode !== undefined) cliOptions.mode = prePromptMode;

  // Fix-4 (P0-BUG-4): In non-interactive mode, collect runtime profile from
  // CLI flags (--provider/--api-key-env/--model) or env vars
  // (PD_PROVIDER/PD_API_KEY_ENV/PD_MODEL). rc-9: when provider is given
  // without apiKeyEnv, fail loud instead of silently writing an unusable
  // profile. rc-3: validate provider allowlist and apiKeyEnv format before
  // writing, reusing the same patterns as prompts.ts.
  if (nonInteractive) {
    const provider = typeof options.provider === 'string' ? options.provider : process.env.PD_PROVIDER;
    const apiKeyEnv = typeof options.apiKeyEnv === 'string' ? options.apiKeyEnv : process.env.PD_API_KEY_ENV;
    const model = typeof options.model === 'string' ? options.model : process.env.PD_MODEL;
    if (provider) {
      const allowedProviders: readonly string[] = ['openai', 'anthropic', 'deepseek'];
      if (!allowedProviders.includes(provider)) {
        const msg = `--provider "${provider}" is not supported. Valid: openai, anthropic, deepseek.`;
        if (jsonMode) {
          console.log(JSON.stringify(buildFailureOutput('runtime_profile_invalid', msg), null, 2));
        } else {
          logger.error(msg);
        }
        process.exit(1);
        return;
      }
      if (!apiKeyEnv) {
        const msg = `--provider "${provider}" given but --api-key-env is missing. Pass --api-key-env OPENAI_API_KEY (or set PD_API_KEY_ENV).`;
        if (jsonMode) {
          console.log(JSON.stringify(buildFailureOutput('runtime_profile_incomplete', msg), null, 2));
        } else {
          logger.error(msg);
        }
        process.exit(1);
        return;
      }
      if (!/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv)) {
        const msg = `--api-key-env "${apiKeyEnv}" is not a valid environment variable name (uppercase letters, digits, underscore; cannot start with a digit).`;
        if (jsonMode) {
          console.log(JSON.stringify(buildFailureOutput('runtime_profile_invalid', msg), null, 2));
        } else {
          logger.error(msg);
        }
        process.exit(1);
        return;
      }
      // Round-4 S2: a blank --model / PD_MODEL is an EXPLICIT invalid value —
      // fail loud instead of silently treating it as omitted (the governance
      // write boundary enforces the same rule).
      if (typeof model === 'string' && model.trim().length === 0) {
        const msg = `--model was given but blank. Pass a non-empty model id, or omit --model to keep the existing configured model (or apply the per-provider default).`;
        if (jsonMode) {
          console.log(JSON.stringify(buildFailureOutput('runtime_profile_invalid', msg), null, 2));
        } else {
          logger.error(msg);
        }
        process.exit(1);
        return;
      }
      cliOptions.runtimeProfile = { provider, apiKeyEnv, model: model || undefined };
      // Round-4 R3 / round-5 S3: --base-url / PD_BASE_URL — an OpenAI-compatible
      // custom endpoint. Present → pi-ai calls it directly and skips the
      // provider model catalog. rc-3: an EXPLICIT blank value fails loud (same
      // rule as blank --model); a value that does not parse as a real http(s)
      // URL fails loud (a prefix regex let `https://` through).
      const baseUrlRaw = typeof options.baseUrl === 'string' ? options.baseUrl : process.env.PD_BASE_URL;
      if (baseUrlRaw !== undefined) {
        const trimmed = baseUrlRaw.trim();
        if (trimmed.length === 0) {
          const msg = `--base-url was given but blank. Pass a valid http(s) endpoint URL, or omit --base-url to use the provider default.`;
          if (jsonMode) {
            console.log(JSON.stringify(buildFailureOutput('runtime_profile_invalid', msg), null, 2));
          } else {
            logger.error(msg);
          }
          process.exit(1);
          return;
        }
        if (!isValidHttpBaseUrl(trimmed)) {
          const msg = `--base-url "${trimmed}" is not a valid http(s) URL with a hostname.`;
          if (jsonMode) {
            console.log(JSON.stringify(buildFailureOutput('runtime_profile_invalid', msg), null, 2));
          } else {
            logger.error(msg);
          }
          process.exit(1);
          return;
        }
        cliOptions.runtimeProfile.baseUrl = trimmed;
      }
    } else if (apiKeyEnv) {
      // rc-3: fail loud — apiKeyEnv without provider is unusable.
      const msg = `--api-key-env given without --provider. Pass --provider openai (or set PD_PROVIDER).`;
      if (jsonMode) {
        console.log(JSON.stringify(buildFailureOutput('runtime_profile_incomplete', msg), null, 2));
      } else {
        logger.error(msg);
      }
      process.exit(1);
      return;
    } else if (options.baseUrl !== undefined || process.env.PD_BASE_URL !== undefined) {
      // Round-5 S3 (rc-9/cli-6): an endpoint without a provider cannot attach
      // to any profile — fail loud instead of silently dropping it (explicit
      // blank included; blanks fail loud in the provider branch too).
      const msg = `--base-url given without --provider. Pass --provider openai (or set PD_PROVIDER).`;
      if (jsonMode) {
        console.log(JSON.stringify(buildFailureOutput('runtime_profile_incomplete', msg), null, 2));
      } else {
        logger.error(msg);
      }
      process.exit(1);
      return;
    }
  }

  // PRI-1278 Phase 5: resolve the background-execution consent for the
  // NON-INTERACTIVE path. Precedence is deliberate:
  //  - explicit --enable-service-host / --register-service-host win;
  //  - --no-service-host is an explicit opt-out;
  //  - --yes accepts the recommended fresh-install default (enable);
  //  - --json / --non-interactive WITHOUT --yes is NOT consent — nothing is
  //    registered and the structured result says consent_required.
  const nonInteractiveServiceHost: ServiceHostConsent = options.enableServiceHost === true
    ? { intent: 'enable', source: 'explicit_flag' }
    : options.registerServiceHost === true
      ? { intent: 'register_only', source: 'explicit_flag' }
      : options.serviceHost === false
        ? { intent: 'opt_out', source: 'policy' }
        : options.yes === true
          ? freshInstall
            ? { intent: 'enable', source: 'recommended_default' }
            : { intent: 'refresh_if_registered', source: 'policy' }
          : freshInstall
            ? { intent: 'consent_required', source: 'policy' }
            : { intent: 'refresh_if_registered', source: 'policy' };

  const installOptions: InstallOptions | null = nonInteractive
    ? {
        language: cliOptions.language || getLanguage(),
        mode: cliOptions.mode || (workspaceInfo.isFirstInstall ? 'force' : 'smart'),
        workspaceDir: cliOptions.workspaceDir || workspaceInfo.detectedPath,
        // Explicitly passed --workspace wins for every host, including the
        // per-host Codex default resolution in install() (PRI-1247).
        workspaceExplicit: cliOptions.workspaceDir !== undefined,
        channels: [...MVP_CHANNELS],
        overwriteConfig: false,
        // PRI-1278 Phase 5: no host flag → Service-Host-only, never OpenClaw.
        host: requestedHost ?? 'none',
        runtimeProfile: cliOptions.runtimeProfile,
        stopGateway: cliOptions.stopGateway === true,
        freshInstall,
        enableServiceHost: nonInteractiveServiceHost.intent === 'enable',
        registerServiceHost: nonInteractiveServiceHost.intent === 'register_only',
        disableServiceHost: nonInteractiveServiceHost.intent === 'opt_out',
        serviceHost: nonInteractiveServiceHost,
      }
    : await runPrompts(cliOptions, workspaceInfo);

  if (!installOptions) {
    if (jsonMode) {
      console.log(JSON.stringify(buildFailureOutput('cancelled', 'Re-run the installer'), null, 2));
    } else {
      logger.info(t('cancel_install'));
    }
    process.exit(0);
    return;
  }

  // Test/hermetic-build override: when set, it must point at a COMPLETE
  // self-contained release asset directory (component trees + _release
  // manifest). Production never sets it. The env value is a PATH reaching
  // install()'s file operations, so it is validated (absolute, no parent
  // traversal) before use — an unvalidated env path here would be a
  // path-traversal trust boundary hole even for a test-only override.
  const pluginDirOverride = process.env.PD_INSTALL_PLUGIN_DIR;
  if (pluginDirOverride !== undefined
    && (!path.isAbsolute(pluginDirOverride) || pluginDirOverride.includes('..'))) {
    console.log(JSON.stringify(buildFailureOutput(
      'invalid_environment',
      `PD_INSTALL_PLUGIN_DIR must be an absolute directory path without '..': ${JSON.stringify(pluginDirOverride)}`,
    ), null, 2));
    process.exit(1);
    return;
  }
  const pluginDir = pluginDirOverride ?? PLUGIN_DIR;
  const result = await install(installOptions, pluginDir, { quiet: jsonMode, nonInteractive: Boolean(nonInteractive) });
  // WorkBuddy remediation (review round-2 #2): the operator-facing hints
  // below must name the directory the console/canary actually manage — the
  // governance workspace for the workbuddy host, the project dir otherwise
  // (same resolution the installer's own nextActions use).
  const operatorWorkspaceDir = resolveConsoleWorkspaceDir(installOptions.host, result.workspaceDir, getHomeDir());
  const routineUpgrade = !freshInstall && installOptions.host === 'none' && !installOptions.workspaceExplicit;
  // Agent-executable post-install checklist — printed in the text branches and
  // attached to --json via toInstallJsonOutput (same derivation, one builder).
  const runtimeUsable = result.success
    || (result.manualActions !== undefined && result.manualActions.length > 0);
  const postInstallGuidance = runtimeUsable
    ? buildPostInstallGuidance({
        hostResults: result.hostResults,
        manualActions: result.manualActions,
        gatewayNotice: result.gatewayNotice,
        components: result.components,
        consoleUrl: result.consoleUrl,
        operatorWorkspaceDir,
      })
    : null;

  if (jsonMode) {
    const output = toInstallJsonOutput(result, { operatorWorkspaceDir, validatePainAutomationWithRuntime: true });
    console.log(JSON.stringify(output, null, 2));
    if (!result.success) {
      process.exit(1);
      return;
    }
  } else {
    if (result.success) {
      console.log();
      logger.success(t(freshInstall ? 'install_complete' : 'update_complete'));
      console.log();
      console.log(t('principles_disciple_setup'));
      console.log();
      console.log(t('detecting_environment'));
      console.log(`  ${t('host_selection_label')}: ${formatHostSelection(installOptions.host, freshInstall)}`);
      console.log(`  Node.js ........................ ${t('node_found')} (${env.nodeVersion})`);
      console.log();
      console.log(t('installing_mvp_components'));
      console.log(`  ${t('runtime_integration')}: ${result.components.plugin}`);
      console.log(`  ${t('operator_cli')}: ${result.components.cli}`);
      console.log(`  ${t('review_console')}: ${result.components.console}${result.components.consoleEntrypoint ? ` (${result.components.consoleEntrypoint})` : ''}`);
      console.log();
      console.log(t('enabled_capabilities'));
      for (const ch of result.enabledChannels) {
        console.log(`  ${ch}`);
      }
      console.log();
      console.log(t('verification'));
      console.log(`  ${t('feature_flags')}: ${result.verification.features}`);
      console.log(`  ${t('runtime_chain')}: ${result.verification.runtimeChain}${result.verification.runtimeChainSkipReason ? ` (${result.verification.runtimeChainSkipReason})` : ''}`);
      // Report saved configuration per real host workspace, never infer from prompt input.
      for (const dir of humanInstallWorkspaceDirs(result, operatorWorkspaceDir, routineUpgrade)) console.log(formatModelProfileLine(dir));
      // SPEC §6.4: registration, host enablement and governance are three
      // INDEPENDENT facts — the summary never infers one from another, and it
      // prints nothing when the install failed.
      for (const line of formatHostStateSummary(result.hostResults, result.success)) console.log(line);
      for (const line of formatHostRefreshLines(result.hostRefreshResults)) console.log(line);
      if (installOptions.host === 'none') {
        for (const line of formatHostNoneInstallLines(operatorWorkspaceDir, result.hostRefreshResults)) console.log(line);
      }
      printPainAutomationBlocks(result, operatorWorkspaceDir, routineUpgrade);
      // PRI-1278 Phase 5: the background-execution fact block.
      if (result.serviceHost !== undefined) {
        printServiceHostSummary(result.serviceHost);
      }
      if (postInstallGuidance !== null) {
        for (const line of formatPostInstallGuidanceLines(postInstallGuidance, t('post_install_checklist'))) console.log(line);
      }
      console.log();
      console.log(t('ready'));
      console.log(`${t('diagnostics')}: pd runtime canary --workspace "${operatorWorkspaceDir}" --json`);
    } else if (isVerifiedPartialInstall(result)) {
      const cliLabel = result.components.cli === 'verified_local_only' ? 'verified (local only)' : result.components.cli;
      const diagCmd = result.components.cli === 'verified_local_only' && result.components.cliLocalPath
        ? `"${result.components.cliLocalPath}" runtime canary --workspace "${operatorWorkspaceDir}" --json`
        : `pd runtime canary --workspace "${operatorWorkspaceDir}" --json`;
      console.log();
      logger.warn(t('install_partial_complete'));
      if (result.reason) logger.info(`${t('install_detail')}: ${result.reason}`);
      console.log();
      console.log(t('principles_disciple_setup'));
      console.log();
      console.log(t('installing_mvp_components'));
      console.log(`  ${t('runtime_integration')}: ${result.components.plugin}`);
      console.log(`  ${t('operator_cli')}: ${cliLabel}`);
      console.log(`  ${t('review_console')}: ${result.components.console}`);
      console.log();
      console.log(t('enabled_capabilities'));
      for (const ch of result.enabledChannels) {
        console.log(`  ${ch}`);
      }
      console.log();
      console.log(t('verification'));
      console.log(`  ${t('feature_flags')}: ${result.verification.features}`);
      console.log(`  ${t('runtime_chain')}: ${result.verification.runtimeChain}${result.verification.runtimeChainSkipReason ? ` (${result.verification.runtimeChainSkipReason})` : ''}`);
      console.log();
      // Runtime-usable partial completions need the same truthful host/Pain
      // state as the success branch; a pending manual host step must not hide
      // the workspace authorization facts that are already knowable.
      if (postInstallGuidance !== null) {
        for (const line of formatHostRefreshLines(result.hostRefreshResults)) console.log(line);
        for (const dir of humanInstallWorkspaceDirs(result, operatorWorkspaceDir, routineUpgrade)) console.log(formatModelProfileLine(dir));
        if (installOptions.host === 'none') {
          for (const line of formatHostNoneInstallLines(operatorWorkspaceDir, result.hostRefreshResults)) console.log(line);
        }
        printPainAutomationBlocks(result, operatorWorkspaceDir, routineUpgrade);
      }
      console.log(t('not_ready_for_release'));
      console.log(`${t('diagnostics')}: ${diagCmd}`);
      // Marketplace contract (2026-11-07): a pending manual step (e.g. the
      // Codex Marketplace install) is the reason this run is a partial
      // completion. Surface it explicitly — already-succeeded hosts stay
      // installed and usable; completing the step and re-running converges.
      if (result.manualActions !== undefined && result.manualActions.length > 0) {
        console.log();
        for (const action of result.manualActions) {
          console.log(`  ${action.hostId} — ${t('manual_action_required')}`);
          console.log(`    ${action.reason ?? t('manual_action_pending')}`);
          console.log(`    ${t('next_action')}: ${action.nextAction}`);
        }
        console.log();
        console.log(`  ${t('manual_action_resume')}: npx create-principles-disciple install --host <target>`);
        if (postInstallGuidance !== null) {
          for (const line of formatPostInstallGuidanceLines(postInstallGuidance, t('post_install_checklist'))) console.log(line);
        }
        if (result.serviceHost !== undefined) {
          printServiceHostSummary(result.serviceHost);
        }
      }
      if (result.nextAction) logger.info(`${t('next_action')}: ${result.nextAction}`);
      process.exit(1);
      return;
    } else {
      const [failure, ...details] = formatInstallFailureLines(result);
      if (failure !== undefined) logger.error(failure);
      for (const detail of details) logger.info(detail);
      process.exit(1);
      return;
    }
  }
}

async function runUninstall(options: Record<string, unknown>): Promise<void> {
  // rc-3-fail-loud: validate --lang the same way runInstall does, instead of
  // silently defaulting any non-'en' value to 'zh'.
  if (!isLanguage(options.lang)) {
    logger.error(`--lang must be 'zh' or 'en', got: ${JSON.stringify(options.lang)}`);
    logger.info(`Next: re-run with --lang zh or --lang en`);
    process.exit(1);
    return;
  }
  setLanguage(options.lang);

  // ADR-0020 §2.3: validate --host (default 'all' for uninstall).
  const rawHost = typeof options.host === 'string' ? options.host : 'all';
  if (!isHostTarget(rawHost)) {
    logger.error(`--host must be one of: ${HOST_TARGETS.join(', ')}. Got: ${JSON.stringify(rawHost)}`);
    logger.info(`Next: re-run with --host openclaw (or --host codex / --host all)`);
    process.exit(1);
    return;
  }
  const host: HostTarget = rawHost;

  console.log(formatInstallerBanner());
  console.log();

  logger.info(`Preparing to uninstall Principles Disciple (host: ${host})...\n`);

  const result = await uninstall({
    force: options.force === true,
    lang: options.lang,
    host,
  });

  if (!result.success) {
    logger.error(`${t('uninstall_failed')}: ${result.error}`);
    process.exit(1);
    return;
  }
}

async function showStatus(options: Record<string, unknown>): Promise<void> {
  // rc-3-fail-loud: validate --lang the same way runInstall does.
  if (!isLanguage(options.lang)) {
    logger.error(`--lang must be 'zh' or 'en', got: ${JSON.stringify(options.lang)}`);
    logger.info(`Next: re-run with --lang zh or --lang en`);
    process.exit(1);
    return;
  }
  setLanguage(options.lang);
  console.log(formatInstallerBanner());
  console.log();

  const status = checkInstallStatus();

  console.log(`${t('install_status')}\n`);

  for (const p of status.paths) {
    const icon = p.type === 'dir' ? '[dir]' : '[file]';
    const statusIcon = p.exists ? t('install_status_ok') : t('install_status_missing');
    console.log(`  ${statusIcon} ${icon} ${p.name}`);
    console.log(`     ${p.path}`);
  }

  console.log();
  if (status.isInstalled) {
    logger.success(t('pd_installed'));
    console.log('\n  User data (MD files, memory, state) is preserved on uninstall');
  } else {
    logger.warn(t('pd_not_installed'));
    console.log(`\n  ${t('install_hint')}:`);
    console.log('  npx create-principles-disciple');
  }

  // SPEC §6.4: the status entry renders the SAME host-state authority the
  // install summary uses (readWorkbuddyHostState + formatHostStateSummary).
  // Registration, enablement and the governance gates are three independent
  // facts; an unreadable source prints UNKNOWN/UNREADABLE instead of a guess.
  console.log();
  for (const line of formatHostStateSummary([readWorkbuddyHostState(getHomeDir())], true)) {
    console.log(line);
  }
}

// cli-7: exported so parser tests can inspect the REAL option registration
// (catches removal/rename/default-change of flags). Not .parse()'d on import —
// see the main-module guard at the bottom of this file.
export const program = new Command();

program
  .name('create-principles-disciple')
  .description('Principles Disciple - MVP-First Integration Wizard')
  .version(pkgVersion);

program
  .command('install', { isDefault: true, hidden: true })
  .description('Install Principles Disciple (MVP-First)')
  .option('-l, --lang <lang>', 'Language (zh/en)', 'zh')
  .option('-f, --force', 'Force overwrite mode', false)
  .option('-s, --smart', 'Smart merge mode', false)
  .option('-w, --workspace <path>', 'Workspace directory')
  .option('-y, --yes', 'Non-interactive mode with defaults', false)
  .option('--non-interactive', 'Skip interactive prompts', false)
  .option('--json', 'Output result as JSON (implies non-interactive)', false)
  // Fix-4 (P0-BUG-4): allow non-interactive LLM runtime profile configuration.
  // When --provider is given, the installer pre-fills pd.default profile
  // instead of leaving it empty (which would cause silent LLM failures).
  .option('--provider <provider>', 'LLM provider for pd.default profile (openai/anthropic/deepseek). Enables non-interactive runtime profile config.')
  .option('--api-key-env <name>', 'Environment variable name holding the LLM API key (e.g. OPENAI_API_KEY). Requires --provider.')
  .option('--model <model>', 'LLM model id (optional; keeps the existing configured model, else applies the per-provider default)')
  .option('--base-url <url>', 'OpenAI-compatible custom endpoint for pd.default (optional; present = call it directly, skip the provider model catalog). Env: PD_BASE_URL.')
  // ADR-0020 §2.3 / PRI-1278 Phase 5: host ADAPTER selector. There is NO
  // default: omitting it means Service-Host-only ('none'). Never OpenClaw.
  .option('--host <host>', 'Host to connect (none/openclaw/codex/workbuddy/all; none = no new host; all = OpenClaw + Codex). Updates also refresh already-connected hosts.')
  // Gateway lock prevention: auto-stop a running OpenClaw gateway before
  // install (avoids EPERM on the backup rename) and restart it afterwards.
  .option('--stop-gateway', 'Stop the OpenClaw gateway before install if running, restart after; explicit Service Host migration requires a verified stopped Gateway', false)
  // PRI-1281 Phase 3 / PRI-1278 Phase 5: scheduler consent. Register creates
  // installed_disabled; enable arms the automatic managed runs. On a FRESH
  // install --yes accepts enable as the recommended default; --json and
  // --non-interactive alone never register anything.
  .option('--register-service-host', 'Register the user-level OS scheduler trigger after install (created DISABLED; consent required)', false)
  .option('--enable-service-host', 'Register AND enable the OS scheduler after install (implies --register-service-host; consent required)', false)
  .option('--no-service-host', 'Do not register or enable the PD Service Host scheduler (explicit opt-out)')
  .action(async (options) => {
    await runInstall(options);
  });

program
  .command('uninstall')
  .alias('remove')
  .alias('rm')
  .description('Uninstall Principles Disciple (preserves user data)')
  .option('-f, --force', 'Force uninstall without confirmation', false)
  .option('-l, --lang <lang>', 'Language (zh/en)', 'zh')
  // ADR-0020 §2.3: host-scoped uninstall. Default 'all' cleans every host
  // PD ever registered with. Operators can scope to one host via --host codex.
  .option('--host <host>', `Host platform (${HOST_TARGETS.join('/')})`, 'all')
  .action(async (options) => {
    await runUninstall(options);
  });

program
  .command('status')
  .description('Check install status')
  .option('-l, --lang <lang>', 'Language (zh/en)', 'zh')
  .action(async (options) => {
    await showStatus(options);
  });

// PRI-850 (SPEC v0.3 §6.1, ADR-0024 §6): the official repair path for
// installations whose update chain is broken or pre-bootstrap. Deploys the
// bootstrap update executor and registers the release metadata source; NEVER
// deploys a product release or changes the installed product version.
program
  .command('repair-update-chain')
  .description('Repair the self-update capability (bootstrap executor + update source) without touching the installed product')
  .option('--json', 'Output result as JSON', false)
  .action(async (options) => {
    // PRI-850 review fix (cli-1): --json stdout must be EXACTLY one parseable
    // JSON document — the logger (and its ℹ/warn banners) is silenced first,
    // so delivery progress can never precede the JSON on stdout.
    if (options.json) setQuietMode(true);
    const { repairUpdateChain } = await import('./installer.js');
    const result = await repairUpdateChain({
      sourcePackageDir: path.resolve(url.fileURLToPath(import.meta.url), '../..'),
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const note of result.notes) console.log(`- ${note}`);
      if (result.success) {
        console.log(`Repair complete: bootstrap ${result.bootstrap?.bootstrapVersion ?? 'n/a'} deployed.`);
        if (result.needsFullInstall) console.log('This installation still needs one full official install to deploy a product release.');
      } else {
        console.error(`Repair failed: ${result.error ?? 'unknown error'}`);
      }
    }
    if (!result.success) process.exitCode = 1;
  });

// PRI-1204 follow-up: explicit repair for historical `hosts` pollution left by
// updates that deployed as `host: 'openclaw'` on WorkBuddy-only / Codex-only
// machines. Dry run by default; the installer removes a host ONLY when absence
// is proven from that host's own readable evidence surface.
program
  .command('repair-host-manifest')
  .description('Remove hosts from ~/.pd/install.json that are provably not installed (dry run by default)')
  .option('--apply', 'Write the repair; the current file is backed up first', false)
  .option('--json', 'Output result as JSON', false)
  .action(async (options) => {
    if (options.json) setQuietMode(true);
    const { repairInstallManifestHosts } = await import('./installer.js');
    const result = repairInstallManifestHosts({ apply: options.apply === true });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Manifest: ${result.manifestPath}`);
      for (const entry of result.entries) console.log(`- ${entry.host}: ${entry.verdict} — ${entry.detail}`);
      if (result.reason !== undefined) {
        console.error(`Refused: ${result.reason}`);
      } else {
        console.log(`Hosts: [${result.before.join(', ')}] -> [${result.after.join(', ')}]`);
      }
      if (result.backupPath !== undefined) console.log(`Backup: ${result.backupPath}`);
      console.log(result.nextAction);
    }
    if (!result.success) process.exitCode = 1;
  });

// ── agent-skill — the pre-install bootstrap skill channel ─────────────────────
// Copies the shipped host-neutral `pd-setup` skill into each host's USER-LEVEL
// skills directory (OpenClaw ~/.openclaw/skills, Codex ~/.agents/skills,
// WorkBuddy ~/.workbuddy/skills), so a host agent knows how to install PD
// BEFORE any PD exists on the machine. Outside the install transaction; never
// touches a target that is not provably ours (ownership marker). Unlike the
// product install, `--host all` covers ALL THREE hosts — the skill is one
// host-neutral body (Owner decision 2026-11-15: no per-host copies).
const agentSkillCmd = program
  .command('agent-skill')
  .description('Manage the pd-setup bootstrap agent skill (pre-install knowledge channel)');

function parseAgentSkillHosts(raw: string | undefined): AgentSkillHost[] | { error: string } {
  if (raw === undefined || raw === 'all') return [...AGENT_SKILL_HOSTS];
  if ((AGENT_SKILL_HOSTS as readonly string[]).includes(raw)) return [raw as AgentSkillHost];
  return { error: `--host must be one of: openclaw, codex, workbuddy, all. Got: ${JSON.stringify(raw)}.` };
}

/**
 * Shared prelude for the three agent-skill subcommands: validates --lang and
 * --host ONCE (the handlers used to repeat this block verbatim) and installs
 * the language before any output so t() resolves the requested locale.
 */
function resolveAgentSkillRequest(
  options: { host: string | undefined; lang: unknown; json: boolean },
): { hosts: readonly AgentSkillHost[] } | { invalid: { flag: string; message: string } } {
  if (!isLanguage(options.lang)) {
    return { invalid: { flag: 'invalid_lang', message: `--lang must be 'zh' or 'en', got: ${JSON.stringify(options.lang)}.` } };
  }
  setLanguage(options.lang);
  const hosts = parseAgentSkillHosts(options.host);
  if (!Array.isArray(hosts)) {
    return { invalid: { flag: 'invalid_host', message: hosts.error } };
  }
  return { hosts };
}

function reportAgentSkillInvalid(invalid: { flag: string; message: string }, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(buildFailureOutput(invalid.flag, invalid.message), null, 2));
  } else {
    console.error(invalid.message);
  }
}

agentSkillCmd
  .command('install')
  .description('Copy the shipped pd-setup skill into the host(s) user-level skills directory')
  .option('--host <host>', 'Host platform (openclaw/codex/workbuddy/all)', 'all')
  .option('-l, --lang <lang>', 'Language (zh/en)', 'zh')
  .option('--json', 'Output result as JSON', false)
  .action(async (options) => {
    const request = resolveAgentSkillRequest(options);
    if ('invalid' in request) {
      reportAgentSkillInvalid(request.invalid, options.json === true);
      process.exitCode = 1;
      return;
    }
    const result = installAgentSkill({ hosts: request.hosts, pluginDir: PLUGIN_DIR });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${t('agent_skill_source_label')}: ${result.skillSource}`);
      for (const entry of result.hosts) {
        console.log(`- ${entry.host}: ${entry.action} → ${entry.path}${entry.reason ? ` (${entry.reason})` : ''}`);
      }
      if (result.reason !== undefined) console.error(`${t('agent_skill_refused_label')}: ${result.reason}`);
      if (result.nextAction !== undefined) console.log(`${t('next_action')}: ${result.nextAction}`);
    }
    if (!result.success) process.exitCode = 1;
  });

agentSkillCmd
  .command('uninstall')
  .description('Remove the pd-setup skill from the host(s) — only when provably ours')
  .option('--host <host>', 'Host platform (openclaw/codex/workbuddy/all)', 'all')
  .option('-l, --lang <lang>', 'Language (zh/en)', 'zh')
  .option('--json', 'Output result as JSON', false)
  .action(async (options) => {
    const request = resolveAgentSkillRequest(options);
    if ('invalid' in request) {
      reportAgentSkillInvalid(request.invalid, options.json === true);
      process.exitCode = 1;
      return;
    }
    const result = uninstallAgentSkill({ hosts: request.hosts });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const entry of result.hosts) {
        console.log(`- ${entry.host}: ${entry.action} → ${entry.path}${entry.reason ? ` (${entry.reason})` : ''}`);
      }
      if (result.reason !== undefined) console.error(`${t('agent_skill_refused_label')}: ${result.reason}`);
      if (result.nextAction !== undefined) console.log(`${t('next_action')}: ${result.nextAction}`);
    }
    if (!result.success) process.exitCode = 1;
  });

agentSkillCmd
  .command('status')
  .description('Show per-host state of the pd-setup skill (read-only)')
  .option('--host <host>', 'Host platform (openclaw/codex/workbuddy/all)', 'all')
  .option('-l, --lang <lang>', 'Language (zh/en)', 'zh')
  .option('--json', 'Output result as JSON', false)
  .action(async (options) => {
    const request = resolveAgentSkillRequest(options);
    if ('invalid' in request) {
      reportAgentSkillInvalid(request.invalid, options.json === true);
      process.exitCode = 1;
      return;
    }
    const states = agentSkillStatus([...request.hosts]);
    if (options.json) {
      console.log(JSON.stringify({ hosts: states }, null, 2));
    } else {
      for (const state of states) {
        const label = state.state === 'installed'
          ? t('agent_skill_state_installed')
          : state.state === 'foreign'
            ? `${t('agent_skill_state_foreign')} (${state.reason})`
            : t('agent_skill_state_not_installed');
        console.log(`- ${state.host}: ${label} → ${state.path}`);
      }
    }
  });

// cli-7: only wire the process handler and parse argv when this module is the
// CLI entry point — NOT when imported by tests (which inspect `program` opts
// directly). Without this guard, importing index.js would run the installer.
//
// PRI-892: Node resolves the main module through symlinks/junctions, so
// `import.meta.url` is the realpath while `process.argv[1]` is the unresolved
// link path that npm/npx `.bin` shims hand to node on Windows. The old raw
// `pathToFileURL(argv[1])` comparison never matched through the shim, so the
// CLI silently exited 0 doing nothing. Canonicalize argv[1] with realpathSync
// before comparing, and keep the import-time (argv[1] is a test runner) path
// returning false so cli-7 stays intact.
function isMainModuleEntry(): boolean {
  const [, entry] = process.argv;
  if (!entry) return false;
  try {
    return url.pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

// rc-9: realpath canonicalization should close the gap, but if some future
// link topology still slips past it while argv[1] unambiguously names *this*
// package's `dist/index.js`, fail loud and run rather than repeat the silent
// no-op. Import-time callers never satisfy this (argv[1] is the test runner).
// path.relative absorbs mixed / and \ separators (win32); deliberately no
// link resolution here — this check exists exactly for when it diverges.
function looksLikeOwnDistEntry(): boolean {
  const [, entry] = process.argv;
  if (!entry) return false;
  const relative = path.relative(path.dirname(PLUGIN_DIR), path.resolve(entry));
  return relative === path.join(path.basename(PLUGIN_DIR), 'dist', 'index.js');
}

const mainModuleEntry = isMainModuleEntry();
if (mainModuleEntry || looksLikeOwnDistEntry()) {
  if (!mainModuleEntry) {
    process.stderr.write(
      'warning: CLI entry started via fallback detection: reason=entry_identity_mismatch nextAction=report-this-line-with-your-invocation-command\n',
    );
  }

  process.on('uncaughtException', (error) => {
    if (error instanceof Error && error.name === 'ExitPromptError') {
      logger.info('Goodbye!');
    } else {
      logger.error(`Uncaught error: ${error.message}`);
      process.exit(1);
    }
  });

  program.parse(process.argv);
}
