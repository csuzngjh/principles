import { select, confirm, input } from '@inquirer/prompts';
import * as path from 'path';
import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';
import { isRecord } from './installer/primitives.js';
import { errnoCode } from './utils/config-file-io.js';
import { resolveCodexHostWorkspace } from './installer/host-orchestration.js';
import { detectWorkspace, inspectWorkspaceDir, type WorkspaceInfo } from './utils/env.js';
import { MVP_CHANNELS, getHomeDir, getConfigYamlPath, validateExistingConfigYamlForPreserve, type MvpChannel, type RuntimeProfileInput, resolveDefaultModelForProvider, isValidHttpBaseUrl } from './mvp-config.js';
import { getInstallLayoutPaths, getWorkbuddyWorkspaceDir } from '@principles/install-layout';
import { setLanguage, getLanguage, t, type Language } from './i18n.js';
import { type HostSelection } from './installers/index.js';
import type { ServiceHostSchedulerIntent } from './service-host-bridge.js';

/**
 * PRI-1278 Phase 5: the background-execution consent as a single, explicit
 * value. Intent says WHAT to do; source says WHY (so the installer can refuse
 * an implicitly-enabled scheduler on a legacy upgrade).
 */
export interface ServiceHostConsent {
  intent: ServiceHostSchedulerIntent;
  source: 'explicit_flag' | 'interactive_consent' | 'recommended_default' | 'policy';
}

export interface InstallOptions {
  language: Language;
  mode: 'smart' | 'force';
  workspaceDir: string;
  /**
   * True when the operator supplied this workspace explicitly (--workspace or
   * the interactive "custom" path). install() uses it to decide whether the
   * Codex host may resolve its own default instead of the shared one (PRI-1247).
   */
  workspaceExplicit?: boolean;
  channels: MvpChannel[];
  overwriteConfig: boolean;
  /**
   * ADR-0020 §2.3 / PRI-1278 Phase 5: host ADAPTER selection, independent of
   * the background execution owner.
   * - 'openclaw' / 'codex' / 'workbuddy' — install that host adapter.
   * - 'all'                             — OpenClaw + Codex.
   * - 'none'                            — Service-Host-only: no host adapter,
   *                                       no fabricated host worker. This is the
   *                                       safe default when --host is omitted.
   */
  host: HostSelection;
  /** Fix-4 (P0-BUG-4): optional LLM runtime profile collected during prompts. */
  runtimeProfile?: RuntimeProfileInput;
  /**
   * When true, the installer auto-stops a running OpenClaw gateway before
   * install (to avoid EPERM on the backup rename) and restarts it afterwards.
   * Set by the --stop-gateway CLI flag.
   */
  stopGateway: boolean;
  /**
   * PRI-1278 Phase 5: a PD install manifest did NOT exist before this run.
   * Only a fresh install may apply the new default (Service Host scheduler
   * registered + enabled, new workspace owned by the Service Host). Legacy
   * installs keep refresh-if-registered semantics.
   */
  freshInstall?: boolean;
  /**
   * PRI-1281 Phase 3 / PRI-1278 Phase 5: EXPLICIT operator consent to
   * register AND enable the scheduler. On a fresh install the interactive
   * prompt defaults to Yes; `--yes` accepts it as the recommended default.
   */
  enableServiceHost?: boolean;
  /**
   * PRI-1281 Phase 3: EXPLICIT operator consent (--register-service-host) to
   * register the scheduler DISABLED (installed_disabled).
   */
  registerServiceHost?: boolean;
  /** PRI-1278 Phase 5: explicit opt-out (`--no-service-host`). */
  disableServiceHost?: boolean;
  /** PRI-1278 Phase 5: the resolved background-execution consent. */
  serviceHost?: ServiceHostConsent;
}

// Fix-4 (P0-BUG-4): Supported pi-ai providers for the interactive prompt.
// Keep in sync with packages/principles-core pi-ai adapter capabilities.
const RUNTIME_PROFILE_PROVIDERS = [
  { name: 'openai', value: 'openai' },
  { name: 'anthropic', value: 'anthropic' },
  { name: 'deepseek', value: 'deepseek' },
] as const;

/**
 * Fix-4 (P0-BUG-4): Interactive prompt for LLM runtime profile.
 *
 * Why this exists: without a configured runtimeProfile, `.pd/config.yaml`
 * leaves `pd.default` provider/model/apiKeyEnv empty, and LLM-dependent
 * features (diagnose, candidate intake, internalization) fail silently
 * (rc-9: no silent fallback). This prompt collects the values up front so
 * first-run experience is not broken.
 *
 * Returns `undefined` when the user skips — installer falls back to empty
 * profile and surfaces a clear next-action pointing to the console settings.
 */
// Round-5 S3: exported for the interactive-collection regression tests (the
// prompt flow IS a public surface; the test scripts the @inquirer layer).
export async function promptRuntimeProfile(): Promise<RuntimeProfileInput | undefined> {
  const providerChoice = await select({
    message: t('model_provider_prompt'),
    choices: [...RUNTIME_PROFILE_PROVIDERS, { name: t('model_provider_skip'), value: '__skip__' as const }],
    default: 'openai',
  });
  if (providerChoice === '__skip__') return undefined;

  const apiKeyEnv = await input({
    message: t('model_key_prompt'),
    default: providerChoice === 'openai' ? 'OPENAI_API_KEY'
      : providerChoice === 'anthropic' ? 'ANTHROPIC_API_KEY'
      : providerChoice === 'deepseek' ? 'DEEPSEEK_API_KEY'
      : 'LLM_API_KEY',
    validate: (value) => {
      const trimmed = value.trim();
      if (!trimmed) return t('model_key_empty');
      if (trimmed.toLowerCase() === 'skip') return true;
      if (!/^[A-Z_][A-Z0-9_]*$/.test(trimmed)) {
        return t('model_key_invalid');
      }
      return true;
    },
  });
  if (apiKeyEnv.trim().toLowerCase() === 'skip') return undefined;

  // Model is optional — sensible defaults exist per provider (round-4 S2: the
  // ONE shared resolution, also applied by the non-interactive install path
  // and the governance write boundary), user can override via console later.
  // We don't prompt for it to keep onboarding short.
  const modelDefault = resolveDefaultModelForProvider(providerChoice);

  // Round-5 S3: the custom-endpoint input exists in BOTH modes (a deployment
  // model id the provider catalog does not know is otherwise rejected). Blank
  // = provider default; anything given must parse as a real http(s) endpoint
  // (the ONE shared validation — a prefix regex let `https://` through).
  const baseUrl = await input({
    message: t('model_endpoint_prompt'),
    default: '',
    validate: (value) => {
      const trimmed = value.trim();
      if (!trimmed) return true;
      if (!isValidHttpBaseUrl(trimmed)) {
        return t('model_endpoint_invalid');
      }
      return true;
    },
  });
  const trimmedBaseUrl = baseUrl.trim();

  return {
    provider: providerChoice,
    model: modelDefault,
    apiKeyEnv: apiKeyEnv.trim(),
    ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
  };
}

/** Inspect the actual workspace's configured binding; never read credentials or call a model. */
function profileState(workspaceDir: string): 'configured' | 'absent' | 'canonical_blank' | 'needs_console' {
  try {
    const parsed: unknown = yaml.load(readFileSync(getConfigYamlPath(workspaceDir), 'utf8'), { schema: yaml.JSON_SCHEMA });
    if (!isRecord(parsed) || !isRecord(parsed.runtimeProfiles) || !isRecord(parsed.internalAgents)) return 'needs_console';
    const profiles = parsed.runtimeProfiles;
    const { defaultRuntime, agents } = parsed.internalAgents;
    const diagnostic = isRecord(agents) && isRecord(agents.diagnostician) ? agents.diagnostician : undefined;
    const id = diagnostic?.runtimeProfile ?? defaultRuntime;
    if (typeof id !== 'string' || !Object.hasOwn(profiles, id)) return 'needs_console';
    const profile = profiles[id];
    // WorkBuddy's existing governance writer can fill this precise scaffold.
    // A custom/partially filled profile or override belongs to the Owner.
    if (id === 'pd.default' && defaultRuntime === id && Object.keys(profiles).length === 1
      && isRecord(profile) && Object.keys(profile).length === 4 && profile.type === 'pi-ai'
      && profile.provider === '' && profile.model === '' && profile.apiKeyEnv === ''
      && isRecord(agents) && Object.values(agents).every(binding => isRecord(binding)
        && typeof binding.enabled === 'boolean' && (binding.runtimeProfile === undefined || binding.runtimeProfile === id))) {
      validateExistingConfigYamlForPreserve(workspaceDir);
      return 'canonical_blank';
    }
    if (!isRecord(profile) || profile.type !== 'pi-ai'
      || typeof profile.provider !== 'string' || !profile.provider.trim()
      || typeof profile.model !== 'string' || !profile.model.trim()
      || typeof profile.apiKeyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(profile.apiKeyEnv)
      || (profile.baseUrl !== undefined && (typeof profile.baseUrl !== 'string' || !isValidHttpBaseUrl(profile.baseUrl)))) return 'needs_console';
    return 'configured';
  } catch (error) {
    return errnoCode(error) === 'ENOENT' ? 'absent' : 'needs_console';
  }
}

/** The current installer can write a new project config, or the requested
 * WorkBuddy governance config. It preserves existing project YAML verbatim;
 * a redirected Codex workspace is initialized separately. Do not offer an
 * input that would actually write to a different workspace. */
async function collectInstallRuntimeProfile(
  host: HostSelection,
  workspace: { workspaceDir: string; explicit: boolean },
  freshInstall: boolean,
): Promise<RuntimeProfileInput | undefined> {
  if (host === 'none' && !freshInstall && !workspace.explicit) return undefined;
  const primary = path.resolve(workspace.workspaceDir);
  const modelWorkspace = host === 'workbuddy' ? getWorkbuddyWorkspaceDir(getHomeDir(), process.env.WORKBUDDY_CONFIG_DIR) : primary;
  const targets = new Map<string, boolean>();
  if (host !== 'codex') targets.set(modelWorkspace, true);
  if (host === 'codex' || host === 'all') {
    try {
      const codexWorkspace = resolveCodexHostWorkspace(workspace);
      targets.set(codexWorkspace, codexWorkspace === primary);
    } catch {
      // The deployed installer reports this as a Codex-only failure. Do not
      // infer that the project workspace is Codex's target or stop OpenClaw.
      console.log(`  Codex — ${t('model_profile_unknown')}`);
    }
  }
  let runtimeProfile: RuntimeProfileInput | undefined;
  for (const [target, canWrite] of targets) {
    const state = profileState(target);
    if (state === 'configured') {
      console.log(`  ${t('model_profile_label')}: ${t('model_profile_preserved')} (${target})`);
    } else if (canWrite && (state === 'absent' || (host === 'workbuddy' && state === 'canonical_blank'))) {
      console.log(`  ${t('model_profile_label')}: ${target}`);
      runtimeProfile = await promptRuntimeProfile();
    } else {
      // The existing config-preservation boundary (or the redirected host
      // initializer) does not write this profile; send the user to the actual
      // workspace's supported edit surface instead of wasting their input.
      console.log(`  ${t('model_profile_label')}: ${t('model_profile_setup_console')} (${target})`);
    }
  }
  return runtimeProfile;
}

/**
 * PRI-1278 Phase 5: prompt for host ADAPTER only. The background execution
 * owner (PD Service Host) is chosen separately and is never implied by this
 * answer. There is no OpenClaw default: 'none' (Service-Host-only) is the
 * safe initial focus so an operator who does not pick a host never gets one
 * installed silently.
 */
export function formatHostSelection(host: HostSelection, freshInstall: boolean): string {
  if (host === 'none') return t(freshInstall ? 'host_choice_fresh_none' : 'host_choice_upgrade_none');
  if (host === 'all') return t('host_choice_pair');
  return host === 'openclaw' ? 'OpenClaw' : host === 'codex' ? 'Codex CLI' : 'WorkBuddy';
}

async function promptHost(freshInstall: boolean, defaultHost: HostSelection = 'none'): Promise<HostSelection> {
  return await select({
    message: t(freshInstall ? 'host_choice_fresh' : 'host_choice_upgrade'),
    choices: [
      {
        name: formatHostSelection('none', freshInstall),
        value: 'none' as const,
        description: t(freshInstall ? 'host_choice_fresh_none_desc' : 'host_choice_upgrade_none_desc'),
      },
      {
        name: 'OpenClaw',
        value: 'openclaw' as const,
        description: t('service_host_host_openclaw_desc'),
      },
      {
        name: 'Codex CLI',
        value: 'codex' as const,
        description: t('service_host_host_codex_desc'),
      },
      {
        name: 'WorkBuddy',
        value: 'workbuddy' as const,
        description: t('service_host_host_workbuddy_desc'),
      },
      {
        name: formatHostSelection('all', freshInstall),
        value: 'all' as const,
        description: t('host_choice_pair_desc'),
      },
    ],
    default: defaultHost,
  });
}

/**
 * PRI-1278 Phase 5: fresh-install background-execution consent. The Service
 * Host uses the CURRENT USER'S OS scheduler, so the disclosure is part of the
 * consent — no hidden persistent trigger.
 */
// WorkBuddy user-facing copy contract (guard: workbuddy-host-installer.test):
// automatic correction detection is conditional; the copy must retain
// the explicit "PD记录痛苦：" prefix for manual marking. The literal lives here because the guard
// greps this file; the localized copy is in i18n.ts.
async function promptServiceHost(): Promise<boolean> {
  console.log(`\n${t('service_host_prompt_title')}`);
  console.log(`  ${t('service_host_prompt_intro')}`);
  console.log(`  ${t('service_host_prompt_os')}`);
  console.log(`  ${t('service_host_prompt_interval')}`);
  console.log(`  ${t('service_host_prompt_independent')}`);
  console.log(`  ${t('service_host_prompt_disable')}`);
  return await confirm({
    message: t('service_host_prompt_confirm'),
    default: true,
  });
}

async function promptLanguage(): Promise<Language> {
  return await select({
    message: 'Select language / 选择语言',
    choices: [
      { name: 'English', value: 'en' as const },
      { name: '中文', value: 'zh' as const },
    ],
    default: 'zh',
  });
}

async function promptInstallMode(defaultMode: 'smart' | 'force' = 'smart'): Promise<'smart' | 'force'> {
  return await select({
    message: t('install_mode'),
    choices: [
      {
        name: t('smart_merge') + ' — ' + t('smart_mode_desc'),
        value: 'smart' as const,
        description: t('smart_mode_desc'),
      },
      {
        name: t('force_overwrite') + ' — ' + t('force_mode_desc'),
        value: 'force' as const,
        description: t('force_mode_desc'),
      },
    ],
    default: defaultMode,
  });
}

async function promptWorkspace(
  workspaceInfo: WorkspaceInfo,
): Promise<{ workspaceDir: string; explicit: boolean }> {
  const choices = [
    {
      name: `${t('use_detected')}: ${workspaceInfo.detectedPath}`,
      value: 'detected' as const,
    },
    {
      name: t('custom_dir'),
      value: 'custom' as const,
    },
  ];

  const selection = await select({
    message: `${t('workspace_dir')} ${workspaceInfo.hasPrinciples ? t('workspace_principles_detected') : ''}`,
    choices,
    default: 'detected',
  });

  if (selection === 'custom') {
    // The default is the HOST-AWARE detected path, not a hardcoded ~/clawd:
    // for Codex that would reintroduce the OpenClaw directory (PRI-1247).
    const workspaceDir = await input({
      message: t('enter_path'),
      default: workspaceInfo.detectedPath,
      validate: (value) => {
        if (!value.trim()) return t('path_empty_error');
        return true;
      },
    });
    return { workspaceDir, explicit: true };
  }

  return { workspaceDir: workspaceInfo.detectedPath, explicit: false };
}

function showMvpCoreChannels(): void {
  console.log(`\n${t('mvp_channels')}`);
  for (const ch of MVP_CHANNELS) {
    const labels: Record<string, Record<Language, string>> = {
      prompt: { en: 'soft principle injection', zh: '软原则注入' },
      code_tool_hook: { en: 'Rule Host hard enforcement', zh: 'Rule Host 强制约束' },
      defer_archive: { en: 'graceful deferral', zh: '优雅延迟' },
    };
    console.log(`  ${ch} — ${labels[ch]?.[getLanguage()] ?? labels[ch]?.en ?? ''}`);
  }
  console.log();
}

async function promptConfirm(options: Partial<InstallOptions>): Promise<boolean> {
  console.log(`\n${t(options.freshInstall === true ? 'install_config' : 'update_config')}`);
  console.log(`  ${t('language')}: ${options.language}`);
  console.log(`  ${t('host_selection_label')}: ${formatHostSelection(options.host ?? 'none', options.freshInstall === true)}`);
  console.log(`  ${t('mode')}: ${options.mode === 'force' ? t('force_overwrite') : t('smart_merge')}`);
  console.log(`  ${t('workspace')}: ${options.workspaceDir}`);
  console.log(`  ${t('mvp_channels_enabled')}: ${MVP_CHANNELS.join(', ')}`);
  // PRI-1278 Phase 5: background execution consent is part of the final
  // confirmation — the operator must see the persistent OS trigger before
  // accepting the install.
  if (options.enableServiceHost === true) {
    console.log(`  ${t('background_scheduler_enabled_summary')}`);
    console.log(`    ${t('background_os_registration')}`);
    console.log(`    ${t('background_os_cycle')}`);
    console.log(`    ${t('background_os_disable')}`);
  } else if (options.registerServiceHost === true) {
    console.log(`  ${t('background_scheduler_registered_summary')}`);
    console.log(`    ${t('background_scheduler_enable_hint')}`);
  } else if (options.serviceHost?.intent === 'refresh_if_registered') {
    console.log(`  ${t('background_scheduler_keep_summary')}`);
  } else {
    console.log(`  ${t('background_scheduler_disabled_summary')}`);
    console.log(`    ${t('background_scheduler_install_hint')}`);
  }
  // WorkBuddy has its OWN write scope beyond the generic workspace (SPEC
  // workbuddy-host-adapter §6): show exactly what will be written and when it
  // takes effect BEFORE the confirmation (install consent = informed consent).
  if (options.host === 'workbuddy') {
    const layout = getInstallLayoutPaths(getHomeDir());
    console.log(`  ${t('workbuddy_write_target')}`);
    console.log(`  ${t('workbuddy_marketplace')}: ${path.join(layout.pdDir, 'workbuddy-marketplace')}`);
    console.log(`  ${t('workbuddy_governance_dir')}: ${getWorkbuddyWorkspaceDir(getHomeDir(), process.env.WORKBUDDY_CONFIG_DIR)}`);
    console.log(`  ${t('workbuddy_write_scope')}`);
    console.log(`  ${t('workbuddy_take_effect')}`);
  }
  // Fix-4: surface runtime profile status so user knows whether LLM features will work.
  if (options.runtimeProfile) {
    console.log(`  ${t('model_profile_label')}: ${t('model_profile_plan_requested').replace('{provider}', options.runtimeProfile.provider ?? '').replace('{model}', options.runtimeProfile.model ?? '')}`);
  } else {
    console.log(`  ${t('model_profile_label')}: ${t(options.freshInstall === true ? 'model_profile_plan_skip_fresh' : 'model_profile_plan_skip_upgrade')}`);
  }

  return await confirm({
    message: t(options.freshInstall === true ? 'confirm_install' : 'update_confirm'),
    default: true,
  });
}

export async function runPrompts(
  cliOptions: Partial<InstallOptions> = {},
  workspaceInfo?: WorkspaceInfo
): Promise<InstallOptions | null> {
  const language = cliOptions.language ?? await promptLanguage();
  setLanguage(language);

  // PRI-1278 Phase 5: prompt for host ADAPTER only (never implied by the
  // background-execution choice). No OpenClaw default.
  const freshInstall = cliOptions.freshInstall === true;
  const host = cliOptions.host ?? await promptHost(freshInstall);

  // The host is only known NOW. The caller's detection is OpenClaw-oriented
  // when --host was not supplied, so re-derive for every other host before
  // showing the workspace default (PRI-1247 + Phase 5 'none').
  const detectionHost = host === 'all' ? 'openclaw' : host;
  const wsInfo = detectionHost === 'openclaw'
    ? (workspaceInfo || detectWorkspace({ host: 'openclaw' }))
    : detectWorkspace({ host: detectionHost });

  // PRI-1278 Phase 5 review: choose the workspace FIRST, then recommend the
  // install mode from THAT directory. The previous order derived `force` from
  // the pre-prompt default; a custom/explicit path holding user files then
  // inherited force and was overwritten.
  const workspaceSelection = cliOptions.workspaceDir !== undefined
    ? { workspaceDir: cliOptions.workspaceDir, explicit: true }
    : await promptWorkspace(wsInfo);

  let { mode } = cliOptions;
  if (!mode) {
    const finalWorkspace = inspectWorkspaceDir(workspaceSelection.workspaceDir);
    const defaultMode = finalWorkspace.isFirstInstall ? 'force' : 'smart';
    // This is the selected workspace's file state, not the global install state.
    console.log(`\n${t(finalWorkspace.isFirstInstall ? 'first_install_detected' : 'existing_install_detected')}: ${workspaceSelection.workspaceDir}`);

    if (!finalWorkspace.isFirstInstall && finalWorkspace.coreFiles.length > 0) {
      console.log(`\n${t('existing_core_files')} ${finalWorkspace.coreFiles.join(', ')}`);
      console.log(`  ${t('smart_mode_desc')}\n`);
    }

    mode = await promptInstallMode(defaultMode);
  }

  showMvpCoreChannels();

  // Fix-4 (P0-BUG-4): collect LLM runtime profile after channels are shown,
  // before final confirmation. Skipped automatically in non-interactive mode
  // (caller passes runtimeProfile via cliOptions or leaves it undefined).
  const runtimeProfile = cliOptions.runtimeProfile !== undefined
    ? cliOptions.runtimeProfile
    : await collectInstallRuntimeProfile(host, workspaceSelection, freshInstall);

  // PRI-1278 Phase 5: on a FRESH install the recommended default is "enable
  // the PD Service Host"; the operator is asked explicitly (default Yes) and
  // the answer is repeated in the final confirmation. An upgrade NEVER gets
  // this prompt — it keeps the existing registration/refresh semantics.
  const explicitServiceHostChoice = cliOptions.enableServiceHost === true
    || cliOptions.registerServiceHost === true
    || cliOptions.disableServiceHost === true;
  let enableServiceHost = cliOptions.enableServiceHost === true;
  if (freshInstall && !explicitServiceHostChoice) {
    enableServiceHost = await promptServiceHost();
  }

  const options: InstallOptions = {
    language,
    mode,
    workspaceDir: workspaceSelection.workspaceDir,
    workspaceExplicit: workspaceSelection.explicit,
    channels: [...MVP_CHANNELS],
    overwriteConfig: false,
    host,
    runtimeProfile,
    stopGateway: cliOptions.stopGateway === true,
    freshInstall,
    enableServiceHost,
    registerServiceHost: cliOptions.registerServiceHost === true && !enableServiceHost,
    disableServiceHost: !enableServiceHost && cliOptions.disableServiceHost === true,
    serviceHost: cliOptions.disableServiceHost === true
      ? { intent: 'opt_out', source: 'policy' }
      : enableServiceHost
        ? { intent: 'enable', source: explicitServiceHostChoice ? 'explicit_flag' : 'interactive_consent' }
        : cliOptions.registerServiceHost === true
          ? { intent: 'register_only', source: 'explicit_flag' }
          : !freshInstall
            ? { intent: 'refresh_if_registered', source: 'policy' }
            : { intent: 'opt_out', source: 'interactive_consent' },
  };

  const confirmed = await promptConfirm(options);
  if (!confirmed) {
    console.log(`\n${t('cancel_install')}\n`);
    return null;
  }

  return options;
}

export { confirm, input, select };
