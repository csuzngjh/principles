import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RecoveryCapabilityEvidence } from '@principles/core/runtime';
import type { ModeDeclarationV2 } from '@principles/core/runtime/internalization/rule-policy-modes';

/**
 * SPEC-RULECODE-HOST-PROMOTION-001 review round 4 (P1): per-capability
 * CLI-channel reachability probes, shared by the pd-cli readiness path and
 * the pd-console readiness assembly (both packages depend on host-runtime).
 *
 * Every probe executes the REAL pd CLI as a bounded subprocess against the
 * TARGET workspace — static command lists, no shell, output capped, timeout
 * enforced. Evidence is produced fresh on every call; nothing is cached and
 * nothing destructive runs:
 * - `pd_status`: `pd activation list --json` (read-only status surface);
 * - `rulecode_deactivate`: `pd activation deactivate --activation-id
 *   recovery-probe-nonexistent --dry-run --json` — the REAL deactivate entry
 *   through real parsing, workspace binding, and target-resolution
 *   preconditions, with the dry-run guard returning BEFORE any governance
 *   audit write or store mutation. A nonexistent probe id keeps the
 *   precondition honest without touching any real activation;
 * - mode_declare / mode_waive: the REAL pd mode declare|waive entry with a
 *   session id that cannot exist in the trajectory. Both commands refuse with
 *   session_not_found only AFTER the governance workspace's trajectory.db was
 *   opened and queried and BEFORE anything is written, so that refusal (not a
 *   success) is the evidence that the entry parses, binds the workspace and
 *   writes nothing.
 *
 * Console-channel capabilities (`rulecode_global_pause`,
 * `owner_review_access`) can never be verified from a CLI subprocess — the
 * caller receives explicit NOT-VERIFIED entries for them instead of
 * fabricated ok flags (fail closed; SPEC R4 §2.4.7).
 */

/**
 * PRI-1202 — single budget authority.
 *
 * The CLI recovery probes run INSIDE one Owner Console HTTP request. The
 * console wrapper (`asyncHandler`) answers 504 once its request budget
 * expires, so two independent literals (probe 15s, request 10s) let a single
 * probe outlive the request it belongs to. The console request budget is the
 * authority; the probe budget is DERIVED from it and must stay strictly
 * smaller, leaving fixed headroom for the console to serialize the response.
 */
export const CONSOLE_REQUEST_BUDGET_MS = 10_000;
/** Headroom reserved inside the console request budget for response assembly. */
export const CLI_RECOVERY_PROBE_HEADROOM_MS = 2_000;
export const CLI_RECOVERY_PROBE_TIMEOUT_MS = CONSOLE_REQUEST_BUDGET_MS - CLI_RECOVERY_PROBE_HEADROOM_MS;
const MAX_STDOUT_BYTES = 1024 * 1024;
export const DEACTIVATE_DRY_RUN_PROBE_ACTIVATION_ID = 'recovery-probe-nonexistent';

/**
 * Resolve the built pd CLI entry for the CURRENT environment. Both layouts
 * place the sibling packages at the same relative depth: repo checkouts at
 * `packages/host-runtime/dist` and installed runtimes at
 * `~/.pd/runtime/host-runtime/dist`, each with `pd-cli/dist/index.js` two
 * levels up. Returns null when no built entry exists (callers fail closed).
 */
export function resolveCliRecoveryEntry(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', 'pd-cli', 'dist', 'index.js'),
    path.resolve(process.cwd(), 'packages', 'pd-cli', 'dist', 'index.js'),
    path.resolve(process.cwd(), 'dist', 'index.js'),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // probe the next candidate
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ProbeRun = {
  ok: true;
  stdout: string;
} | {
  ok: false;
  detail: string;
};

interface RunBudget {
  timeoutMs: number;
  /** Exit codes that still count as a conclusive answer (default `[0]`). */
  acceptedExitCodes?: readonly number[];
}

function runCli(cliEntry: string, args: readonly string[], budget: RunBudget): Promise<ProbeRun> {
  const { timeoutMs, acceptedExitCodes = [0] } = budget;
  return new Promise(resolve => {
    // Static argv list — no shell, no interpolated command string.
    const child = spawn(process.execPath, [cliEntry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: ProbeRun): void => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      child.removeAllListeners();
      resolve(result);
    };
    timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, detail: 'cli probe timeout' });
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', () => { /* outcome rides on exit code + stdout */ });
    child.on('error', error => finish({ ok: false, detail: `spawn failed: ${error instanceof Error ? error.message : String(error)}` }));
    child.on('close', code => {
      if (code === null || !acceptedExitCodes.includes(code)) {
        finish({ ok: false, detail: `exited with code ${code}` });
        return;
      }
      finish({ ok: true, stdout });
    });
  });
}

function pathResolved(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 47) end -= 1;
  return normalized.slice(0, end).toLowerCase();
}

export interface CliRecoveryProbeOptions {
  /** Absolute path to the built pd CLI entry (dist/index.js). */
  cliEntry: string;
  workspaceDir: string;
  /** When supplied, the status listing must include this activation (workspace-targeting proof). */
  expectedActivationId?: string;
  /**
   * Probe budget in ms (default `CLI_RECOVERY_PROBE_TIMEOUT_MS`, derived from
   * the console request budget). A timeout fails the capability closed —
   * tests on loaded machines may raise it, but the default must stay strictly
   * inside one console request.
   */
  timeoutMs?: number;
}

function capability(capabilityId: 'pd_status' | 'rulecode_deactivate' | 'mode_declare' | 'mode_waive' | 'rulecode_global_pause' | 'owner_review_access', evidence: Omit<RecoveryCapabilityEvidence, 'capabilityId' | 'channel'> & { channel: 'cli' | 'console' }): RecoveryCapabilityEvidence {
  return {
    capabilityId,
    ...evidence,
  };
}

const CONSOLE_UNVERIFIABLE_DETAIL = 'console-channel control: verifying the HTTP-only recovery entry requires the Owner Console process; a CLI subprocess cannot produce this evidence';

/** `pd activation list --json` — the pd_status status surface, read-only. */
export async function probeCliActivationStatus(options: CliRecoveryProbeOptions): Promise<RecoveryCapabilityEvidence> {
  const run = await runCli(options.cliEntry, ['activation', 'list', '--json', '--workspace', options.workspaceDir], { timeoutMs: options.timeoutMs ?? CLI_RECOVERY_PROBE_TIMEOUT_MS });
  if (!run.ok) return capability('pd_status', { channel: 'cli', ok: false, workspaceMatched: false, detail: `pd activation list: ${run.detail}` });
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return capability('pd_status', { channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd activation list: stdout is not parseable JSON' });
  }
  const activations = isRecord(parsed) && Array.isArray(parsed.activations) ? parsed.activations : undefined;
  if (activations === undefined) {
    return capability('pd_status', { channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd activation list: output carries no activations listing' });
  }
  if (options.expectedActivationId !== undefined) {
    const listed = activations.some(entry => isRecord(entry) && entry.activationId === options.expectedActivationId);
    if (!listed) {
      return capability('pd_status', { channel: 'cli', ok: false, workspaceMatched: false, detail: `pd activation list: the target workspace listing does not include activation ${options.expectedActivationId}` });
    }
  }
  return capability('pd_status', { channel: 'cli', ok: true, workspaceMatched: true });
}

/**
 * `pd activation deactivate --dry-run` — the REAL deactivate entry (parsing,
 * workspace binding, target resolution, preconditions) without audit write or
 * store mutation. The probe id does not exist, so the precondition outcome is
 * an honest not-found while the entry itself is proven executable.
 */
export async function probeCliDeactivateDryRun(options: CliRecoveryProbeOptions): Promise<RecoveryCapabilityEvidence> {
  const run = await runCli(options.cliEntry, ['activation', 'deactivate', '--activation-id', DEACTIVATE_DRY_RUN_PROBE_ACTIVATION_ID, '--dry-run', '--json', '--workspace', options.workspaceDir], { timeoutMs: options.timeoutMs ?? CLI_RECOVERY_PROBE_TIMEOUT_MS });
  if (!run.ok) return capability('rulecode_deactivate', { channel: 'cli', ok: false, workspaceMatched: false, detail: `pd activation deactivate --dry-run: ${run.detail}` });
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return capability('rulecode_deactivate', { channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd activation deactivate --dry-run: stdout is not parseable JSON' });
  }
  if (!isRecord(parsed) || parsed.dryRun !== true || typeof parsed.workspaceDir !== 'string') {
    return capability('rulecode_deactivate', { channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd activation deactivate --dry-run: output is not a structured dry-run result' });
  }
  if (pathResolved(options.workspaceDir) !== pathResolved(String(parsed.workspaceDir))) {
    return capability('rulecode_deactivate', { channel: 'cli', ok: false, workspaceMatched: false, detail: `pd activation deactivate --dry-run: bound to ${String(parsed.workspaceDir)}, not the governed workspace` });
  }
  return capability('rulecode_deactivate', { channel: 'cli', ok: true, workspaceMatched: true });
}

/**
 * A declaration `pd mode declare` accepts; the probe never gets as far as recording it.
 * Typed against the current contract so a later required field fails this build instead of
 * turning the probe into a false "mode_declare unreachable" (which fails emergency_controls).
 */
const MODE_PROBE_DECLARATION = JSON.stringify({
  version: 2,
  situation: { class: 'substantial', reason: 'recovery reachability probe' },
  mode: 'plan',
  acts: { scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] } },
  decisionBasis: {
    principles: [],
    rationale: 'Synthetic probe declaration: no PD principle grounds it and nothing is recorded.',
  },
} satisfies ModeDeclarationV2);
const MODE_PROBE_REASON = 'recovery reachability probe, nothing is recorded';

/**
 * Judges the output of a `pd mode ...` probe run. The only passing result is the refusal
 * the command gives AFTER it queried the governance workspace's trajectory and BEFORE it
 * writes anything; a run that recorded something, or was refused earlier, is not evidence.
 */
function judgeModeProbe(command: string, run: ProbeRun): { ok: true } | { ok: false; detail: string } {
  if (!run.ok) return { ok: false, detail: `${command}: ${run.detail}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return { ok: false, detail: `${command}: stdout is not parseable JSON` };
  }
  if (!isRecord(parsed) || parsed.status !== 'refused' || typeof parsed.reason !== 'string') {
    return { ok: false, detail: `${command}: output is not a structured refusal (the probe must never record anything)` };
  }
  if (parsed.reason !== 'session_not_found') {
    return { ok: false, detail: `${command}: refused with ${parsed.reason} before the governance workspace was consulted` };
  }
  if (typeof parsed.detail !== 'string' || !parsed.detail.startsWith('session_not_present_in_trajectory')) {
    return { ok: false, detail: `${command}: the governance workspace's trajectory was not queried (${typeof parsed.detail === 'string' ? parsed.detail.split(';')[0] : 'no detail'})` };
  }
  return { ok: true };
}

function modeEvidence(capabilityId: 'mode_declare' | 'mode_waive', command: string, run: ProbeRun): RecoveryCapabilityEvidence {
  const verdict = judgeModeProbe(command, run);
  if (!verdict.ok) return capability(capabilityId, { channel: 'cli', ok: false, workspaceMatched: false, detail: verdict.detail });
  return capability(capabilityId, { channel: 'cli', ok: true, workspaceMatched: true });
}

/**
 * `pd mode waive` against a session id that cannot exist: the real entry, parsing and
 * workspace binding, refused with `session_not_found` before any quota or store write.
 */
export async function probeCliModeWaive(options: CliRecoveryProbeOptions): Promise<RecoveryCapabilityEvidence> {
  const run = await runCli(
    options.cliEntry,
    ['mode', 'waive', '--workspace', options.workspaceDir, '--project', options.workspaceDir, '--session', `pd-recovery-probe-${randomUUID()}`, '--rule', 'recovery-probe', '--reason', MODE_PROBE_REASON, '--json'],
    { timeoutMs: options.timeoutMs ?? CLI_RECOVERY_PROBE_TIMEOUT_MS, acceptedExitCodes: [1] },
  );
  return modeEvidence('mode_waive', 'pd mode waive', run);
}

/**
 * `pd mode declare` with a valid declaration in a throw-away project directory and a
 * session id that cannot exist: refused with `session_not_found` after the declaration
 * was read and validated and before anything is recorded. The directory is removed again.
 */
export async function probeCliModeDeclare(options: CliRecoveryProbeOptions): Promise<RecoveryCapabilityEvidence> {
  let projectDir: string | undefined;
  try {
    projectDir = mkdtempSync(path.join(tmpdir(), 'pd-recovery-probe-'));
    mkdirSync(path.join(projectDir, '.principles', 'modes'), { recursive: true });
    writeFileSync(path.join(projectDir, '.principles', 'modes', 'probe.json'), MODE_PROBE_DECLARATION, 'utf8');
    const run = await runCli(
      options.cliEntry,
      ['mode', 'declare', '--workspace', options.workspaceDir, '--project', projectDir, '--session', `pd-recovery-probe-${randomUUID()}`, '--file', '.principles/modes/probe.json', '--json'],
      { timeoutMs: options.timeoutMs ?? CLI_RECOVERY_PROBE_TIMEOUT_MS, acceptedExitCodes: [1] },
    );
    return modeEvidence('mode_declare', 'pd mode declare', run);
  } catch (error: unknown) {
    return capability('mode_declare', { channel: 'cli', ok: false, workspaceMatched: false, detail: `pd mode declare: probe setup failed: ${error instanceof Error ? error.message : String(error)}` });
  } finally {
    if (projectDir !== undefined) rmSync(projectDir, { recursive: true, force: true });
  }
}

/**
 * The four CLI-channel capabilities (run concurrently so the batch stays inside one console
 * request budget) plus explicit NOT-VERIFIED entries for the console channel (fail closed,
 * never fabricated).
 */
export async function probeCliRecoveryCapabilities(options: CliRecoveryProbeOptions): Promise<RecoveryCapabilityEvidence[]> {
  const [status, deactivate, modeDeclare, modeWaive] = await Promise.all([
    probeCliActivationStatus(options),
    probeCliDeactivateDryRun(options),
    probeCliModeDeclare(options),
    probeCliModeWaive(options),
  ]);
  return [
    status,
    deactivate,
    modeDeclare,
    modeWaive,
    capability('rulecode_global_pause', { channel: 'console', ok: false, workspaceMatched: false, detail: CONSOLE_UNVERIFIABLE_DETAIL }),
    capability('owner_review_access', { channel: 'console', ok: false, workspaceMatched: false, detail: CONSOLE_UNVERIFIABLE_DETAIL }),
  ];
}