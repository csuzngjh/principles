import { type Ora } from 'ora';
import type { InstallRunMode } from './host-orchestration.js';

interface InstallStep {
  name: string;
  weight: number;
}

const INSTALL_STEPS: InstallStep[] = [
  { name: 'Checking built plugin', weight: 3 },
  { name: 'Checking workspace rule compatibility', weight: 1 },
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
  { name: 'Verifying demo', weight: 5 },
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

export function terminalProgressSurface(spinner: Ora): ProgressSurface {
  return {
    report: (message, percent) => { spinner.text = percent === null ? message : `${message} (${percent}%)`; },
    succeed: (message) => { spinner.succeed(message); },
    warn: (message) => { spinner.warn(message); },
    fail: (message) => { spinner.fail(message); },
  };
}

/**
 * Status line for a run nobody is watching in a terminal: every step is
 * handed to the caller exactly as the spinner would have shown it. The three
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
