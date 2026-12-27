import { type Ora } from 'ora';
import { t } from '../i18n.js';
import { logger } from '../utils/logger.js';
import type { InstallRunMode } from './host-orchestration.js';

interface InstallStep {
  name: string;
  weight: number;
}

const INSTALL_STEPS: InstallStep[] = [
  { name: 'Checking built plugin', weight: 3 },
  { name: 'Backing up existing install', weight: 3 },
  { name: 'Installing bundled @principles/core', weight: 8 },
  { name: 'Validating bundled core dependencies', weight: 5 },
  { name: 'Installing bundled @principles/host-runtime', weight: 3 },
  { name: 'Validating bundled host runtime dependencies', weight: 5 },
  { name: 'Installing bundled @principles/codex-adapter', weight: 3 },
  { name: 'Installing plugin', weight: 10 },
  { name: 'Preparing core library for plugin', weight: 3 },
  { name: 'Validating bundled plugin dependencies', weight: 10 },
  { name: 'Installing pd CLI', weight: 8 },
  { name: 'Preparing core library for pd-cli', weight: 3 },
  { name: 'Verifying pd CLI', weight: 3 },
  { name: 'Installing pd-console', weight: 8 },
  { name: 'Preparing core library for console', weight: 3 },
  { name: 'Validating bundled console dependencies', weight: 5 },
  { name: 'Reconciling canonical core junction', weight: 1 },
  { name: 'Verifying pd-console', weight: 3 },
  { name: 'Copying templates', weight: 3 },
  { name: 'Generating config.yaml', weight: 2 },
  { name: 'Creating config', weight: 2 },
  { name: 'Verifying runtime chain', weight: 5 },
  { name: 'Updating host config', weight: 3 },
];

const TOTAL_WEIGHT = INSTALL_STEPS.reduce((sum, step) => sum + step.weight, 0);

/** The installer's weighted completion at a step; null outside the step table. */
function installPercent(currentStep: number): number | null {
  if (currentStep < 0 || currentStep >= INSTALL_STEPS.length) return null;
  const completedWeight = INSTALL_STEPS.slice(0, currentStep + 1).reduce((sum, step) => sum + step.weight, 0);
  return Math.round((completedWeight / TOTAL_WEIGHT) * 100);
}

/**
 * What the installer needs from its status line: the current step, and the
 * three ways a run can end. The interactive spinner satisfies it, and so does
 * the relay that narrates a quiet run to another surface.
 */
export interface ProgressSurface {
  /** One step: its label, and the weighted completion (null when unknown). */
  report(message: string, percent: number | null): void;
  succeed(message?: string): void;
  warn(message?: string): void;
  fail(message?: string): void;
}

// Match the actual message, not the legacy weighted table: some real stages
// (e.g. release manager or database initialization) are not in that table.
// Keep the narrated-progress message/percent contract unchanged.
const TERMINAL_STEP_KEYS: Readonly<Record<string, string>> = {
  'Checking built plugin...': 'progress_check_package',
  'Backing up existing install...': 'progress_backup',
  'Installing bundled @principles/core...': 'progress_core',
  'Validating bundled core dependencies...': 'progress_core_dependencies',
  'Installing bundled @principles/host-runtime...': 'progress_host_runtime',
  'Validating bundled host runtime dependencies...': 'progress_host_dependencies',
  'Installing bundled @principles/codex-adapter...': 'progress_codex',
  'Installing release-manager authority module...': 'progress_release_manager',
  'Installing plugin...': 'progress_plugin',
  'Preparing core library for plugin...': 'progress_plugin_core',
  'Validating bundled plugin dependencies...': 'progress_plugin_deps',
  'Installing pd CLI...': 'progress_cli',
  'Preparing core library for pd-cli...': 'progress_cli_core',
  'Verifying pd CLI...': 'progress_cli_verify',
  'Installing pd-console...': 'progress_console',
  'Preparing core library for console...': 'progress_console_core',
  'Validating bundled console dependencies...': 'progress_console_deps',
  'Reconciling canonical core junction...': 'progress_shared_files',
  'Verifying pd-console...': 'progress_console_verify',
  'Copying templates...': 'progress_templates',
  'Generating config.yaml...': 'progress_generate_config',
  'Creating config...': 'progress_create_config',
  'Initializing PD databases...': 'progress_databases',
  'Verifying runtime chain...': 'progress_runtime_verify',
  'Updating host config...': 'progress_host_config',
  'Install complete!': 'install_complete',
  'Install failed': 'install_failed',
};

function terminalProgressMessage(message: string): string {
  const key = Object.hasOwn(TERMINAL_STEP_KEYS, message) ? TERMINAL_STEP_KEYS[message] : undefined;
  if (key !== undefined) return t(key);
  const refresh = /^Refreshing (openclaw|codex|workbuddy) host binding\.\.\.$/.exec(message);
  if (refresh?.[1]) return t('progress_refresh_host').replace('{host}', refresh[1]);
  const partial = /^Install partially complete — (\d+) manual step\(s\) pending \(details below\)$/.exec(message);
  if (partial?.[1]) return t('progress_manual_steps').replace('{count}', partial[1]);
  return message;
}

export function terminalProgressSurface(spinner: Ora): ProgressSurface {
  return {
    report: (message) => { spinner.text = terminalProgressMessage(message); },
    succeed: (message) => { spinner.succeed(message === undefined ? undefined : terminalProgressMessage(message)); },
    warn: (message) => { spinner.warn(message === undefined ? undefined : terminalProgressMessage(message)); },
    fail: (message) => { spinner.fail(message === undefined ? undefined : terminalProgressMessage(message)); },
  };
}

/** Plain logs for pipes, CI and terminals that cannot safely animate. */
export function plainProgressSurface(): ProgressSurface {
  logger.info(t('progress_start'));
  return {
    report: (message) => { logger.info(terminalProgressMessage(message)); },
    succeed: (message) => { if (message !== undefined) logger.success(terminalProgressMessage(message)); },
    warn: (message) => { if (message !== undefined) logger.warn(terminalProgressMessage(message)); },
    fail: (message) => { if (message !== undefined) logger.error(terminalProgressMessage(message)); },
  };
}

/**
 * Status line for a run nobody is watching in a terminal: every step is
 * handed to the caller with its existing weighted-percent contract. The three
 * terminal markers print nothing — the result of the run travels in its
 * return value.
 */
export function narratedProgress(onStep: NonNullable<InstallRunMode['onProgress']>): ProgressSurface {
  return {
    report: (message, percent) => { onStep({ message, percent }); },
    succeed: () => { /* narrated by the result, not by a terminal line */ },
    warn: () => { /* same */ },
    fail: () => { /* same */ },
  };
}

export function updateProgress(spinner: ProgressSurface | null, currentStep: number, message: string): void {
  if (!spinner) return;

  spinner.report(message, installPercent(currentStep));
}
